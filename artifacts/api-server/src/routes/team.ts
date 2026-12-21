import { Router } from "express";
import { eq, and, ne, sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { teamMembersTable, projectsTable, usersTable, user as betterAuthUser } from "@workspace/db";
import { requireUserId, requireProjectOwnershipParam, requireOwnerOnly } from "../lib/authz.js";
import { z } from "zod/v4";
import { randomBytes } from "crypto";
import { Resend } from "resend";

const router = Router();

const INVITE_EXPIRY_DAYS = 7;
const MAX_ADDITIONAL_SEATS = 5; // one owner + five additional members

/** Unique active team members across EVERY project in the owner's subscription. */
async function countSubscriptionActiveMembers(ownerId: string, excludeEmail?: string): Promise<number> {
  const conditions = [eq(projectsTable.ownerId, ownerId), eq(teamMembersTable.status, "active")];
  if (excludeEmail) conditions.push(ne(teamMembersTable.email, excludeEmail));
  const rows = await db
    .selectDistinct({ email: teamMembersTable.email })
    .from(teamMembersTable)
    .innerJoin(projectsTable, eq(teamMembersTable.projectId, projectsTable.id))
    .where(and(...conditions));
  return rows.length;
}

router.param("id", requireProjectOwnershipParam());

// ── List team members ────────────────────────────────────────────────────────
router.get("/projects/:id/team", async (req, res): Promise<void> => {
  const projectId = req.project!.id;
  const members = await db
    .select()
    .from(teamMembersTable)
    .where(
      and(
        eq(teamMembersTable.projectId, projectId),
        // exclude revoked from list shown to non-owners? No — show all so owner can re-invite
      )
    );
  // Never expose invitation tokens or other private fields in listing responses.
  res.json({ members: members.map(({ inviteToken, invitedByUserId, ...safe }) => safe) });
});

// ── Invite a team member ──────────────────────────────────────────────────────
router.post("/projects/:id/team/invite", requireOwnerOnly, async (req, res): Promise<void> => {
  const project = req.project!;

  if (project.plan !== "agency") {
    res.status(403).json({ error: "Team Members are available on the Agency plan only. Upgrade to unlock this feature." });
    return;
  }

  const schema = z.object({ email: z.string().email(), role: z.enum(["member", "admin"]).default("member") });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request", details: parsed.error.issues });
    return;
  }
  const { email, role } = parsed.data;
  const ownerId = project.ownerId;
  if (!ownerId) {
    res.status(400).json({ error: "This project has no owner." });
    return;
  }

  // Seat limit: one owner + up to MAX_ADDITIONAL_SEATS additional people.
  const activeSeats = await countSubscriptionActiveMembers(ownerId, email);

  const [existing] = await db
    .select()
    .from(teamMembersTable)
    .where(and(eq(teamMembersTable.projectId, project.id), eq(teamMembersTable.email, email)));
  if (existing && existing.status === "active") {
    res.status(409).json({ error: "This person is already an active team member." });
    return;
  }
  if (!existing && activeSeats >= MAX_ADDITIONAL_SEATS) {
    res.status(403).json({ error: `Agency plan includes one owner plus up to ${MAX_ADDITIONAL_SEATS} team members. Remove a member to invite someone new.` });
    return;
  }

  const token = randomBytes(32).toString("hex");
  const userId = requireUserId(req, res);
  if (!userId) return;

  let memberId: number;
  if (existing) {
    // Resend invite (update token + reset to pending)
    const [updated] = await db
      .update(teamMembersTable)
      .set({ inviteToken: token, status: "pending", invitedAt: new Date(), acceptedAt: null, role, invitedByUserId: userId })
      .where(eq(teamMembersTable.id, existing.id))
      .returning({ id: teamMembersTable.id });
    memberId = updated.id;
  } else {
    const [inserted] = await db.insert(teamMembersTable).values({
      projectId: project.id,
      invitedByUserId: userId,
      email,
      role,
      status: "pending",
      inviteToken: token,
    }).returning({ id: teamMembersTable.id });
    memberId = inserted.id;
  }

  // Persist the invitation BEFORE attempting delivery; report delivery honestly.
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    await db.update(teamMembersTable).set({ status: "delivery_failed" }).where(eq(teamMembersTable.id, memberId));
    res.status(502).json({ ok: false, error: "Email delivery is not configured. The invitation was not sent." });
    return;
  }

  const resend = new Resend(apiKey);
  const domain = (process.env.REPLIT_DOMAINS ?? "").split(",")[0]?.trim();
  const appUrl = domain ? `https://${domain}` : "https://usegrowthforge.com";
  const acceptUrl = `${appUrl}/team/accept?token=${token}`;

  const sendResult = await resend.emails.send({
      from: "GrowthForge AI <team@usegrowthforge.com>",
      to: [email],
      subject: `You've been invited to collaborate on ${project.name}`,
      html: `
        <div style="font-family:sans-serif;max-width:520px;margin:0 auto;background:#040B14;color:#fff;border-radius:12px;overflow:hidden;">
          <div style="padding:24px 32px;background:#040B14;border-bottom:1px solid #1a2a3a;">
            <span style="color:#00E676;font-size:20px;font-weight:900;letter-spacing:-0.5px;">GrowthForge AI</span>
          </div>
          <div style="padding:32px;">
            <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;">You're invited to join a project</h2>
            <p style="color:#7a8fa6;margin:0 0 24px;">You've been invited to collaborate on <strong style="color:#fff;">${project.name}</strong> on GrowthForge AI.</p>
            <a href="${acceptUrl}" style="display:inline-block;background:#00E676;color:#040B14;font-weight:700;padding:14px 28px;border-radius:10px;text-decoration:none;font-size:15px;">Accept Invitation</a>
            <p style="color:#4a5f72;font-size:12px;margin-top:24px;">Or copy this link: ${acceptUrl}</p>
            <p style="color:#4a5f72;font-size:12px;margin-top:8px;">If you didn't expect this invitation, you can safely ignore this email.</p>
          </div>
        </div>
      `,
    }).catch((err) => ({ error: err }));

  if ((sendResult as { error?: unknown })?.error) {
    await db.update(teamMembersTable).set({ status: "delivery_failed" }).where(eq(teamMembersTable.id, memberId));
    res.status(502).json({ ok: false, error: "Invitation email failed to send. No invitation was delivered." });
    return;
  }

  res.status(201).json({ ok: true, message: `Invitation sent to ${email}` });
});

// ── Remove / revoke a team member ────────────────────────────────────────────
router.delete("/projects/:id/team/:memberId", requireOwnerOnly, async (req, res): Promise<void> => {
  const projectId = req.project!.id;
  const memberId = parseInt(String(req.params.memberId ?? ""), 10);
  if (isNaN(memberId)) { res.status(400).json({ error: "Invalid member id" }); return; }

  const [member] = await db
    .select()
    .from(teamMembersTable)
    .where(and(eq(teamMembersTable.id, memberId), eq(teamMembersTable.projectId, projectId)));
  if (!member) { res.status(404).json({ error: "Team member not found" }); return; }

  await db
    .update(teamMembersTable)
    .set({ status: "revoked", inviteToken: null })
    .where(eq(teamMembersTable.id, memberId));

  res.json({ ok: true });
});

// ── Accept invite (authenticated) ────────────────────────────────────────────
router.post("/team/accept", async (req, res): Promise<void> => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const schema = z.object({ token: z.string().min(1) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Missing token" }); return; }

  const [member] = await db
    .select()
    .from(teamMembersTable)
    .where(eq(teamMembersTable.inviteToken, parsed.data.token));

  if (!member) { res.status(404).json({ error: "Invitation not found or already used." }); return; }
  if (member.status === "active") { res.json({ ok: true, projectId: member.projectId, alreadyMember: true }); return; }
  if (member.status === "revoked") { res.status(403).json({ error: "This invitation has been revoked." }); return; }
  if (member.status === "delivery_failed") { res.status(403).json({ error: "This invitation was not delivered. Ask the owner to resend it." }); return; }

  // Expiring invitations
  const expiresAt = member.invitedAt.getTime() + INVITE_EXPIRY_DAYS * 24 * 60 * 60 * 1000;
  if (Date.now() > expiresAt) {
    res.status(410).json({ error: "This invitation has expired. Ask the owner to resend it." });
    return;
  }

  // Verified recipient: authenticated email must exist, be verified by the
  // authoritative Better Auth system, AND match the invited email.
  const [authUser] = await db.select({ email: usersTable.email }).from(usersTable).where(eq(usersTable.id, userId));
  const [authIdentity] = await db
    .select({ emailVerified: betterAuthUser.emailVerified })
    .from(betterAuthUser)
    .where(eq(betterAuthUser.id, userId));
  if (!authUser?.email || !authIdentity?.emailVerified) {
    res.status(403).json({ error: "Your account's email address is not verified. Verify your email before accepting this invitation." });
    return;
  }
  if (member.email.trim().toLowerCase() !== authUser.email.trim().toLowerCase()) {
    res.status(403).json({ error: "This invitation was sent to a different email address. Sign in with that address to accept." });
    return;
  }

  const [project] = await db
    .select({ id: projectsTable.id, name: projectsTable.name, ownerId: projectsTable.ownerId })
    .from(projectsTable)
    .where(eq(projectsTable.id, member.projectId));

  // Atomic single-use acceptance + subscription-wide seat enforcement in one
  // transaction (locks the member row to serialize concurrent accepts).
  let accepted = false;
  let seatError: string | null = null;
  await db.transaction(async (tx) => {
    // Serialize concurrent acceptances for the same owner's subscription. Locking
    // the individual invitation row is not enough: two different invitations
    // racing simultaneously each lock their own row and can both pass the
    // subscription-wide seat count below. An owner-scoped advisory lock makes
    // the final-seat race impossible.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"agency-seat:" + project!.ownerId}))`);
    const [locked] = await tx.select().from(teamMembersTable).where(eq(teamMembersTable.id, member.id)).for("update");
    if (!locked || locked.status !== "pending" || !locked.inviteToken) return;

    const activeSeats = await tx
      .selectDistinct({ email: teamMembersTable.email })
      .from(teamMembersTable)
      .innerJoin(projectsTable, eq(teamMembersTable.projectId, projectsTable.id))
      .where(and(eq(projectsTable.ownerId, project!.ownerId ?? ""), eq(teamMembersTable.status, "active"), ne(teamMembersTable.email, member.email)));
    if (activeSeats.length >= MAX_ADDITIONAL_SEATS) {
      seatError = `Agency plan includes one owner plus up to ${MAX_ADDITIONAL_SEATS} team members.`;
      return;
    }

    await tx
      .update(teamMembersTable)
      .set({ userId, status: "active", acceptedAt: new Date(), inviteToken: null })
      .where(eq(teamMembersTable.id, member.id));
    accepted = true;
  });

  if (seatError) { res.status(403).json({ error: seatError }); return; }
  if (!accepted) { res.status(409).json({ error: "Invitation already used or no longer valid." }); return; }

  res.json({ ok: true, projectId: member.projectId, projectName: project?.name });
});

export default router;
