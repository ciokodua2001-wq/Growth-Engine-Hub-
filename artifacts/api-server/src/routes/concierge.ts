import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import { db } from "@workspace/db";
import { conciergeRequestsTable, adminNotificationsTable, usersTable } from "@workspace/db";
import { eq, desc, and, lt, isNull } from "drizzle-orm";
import { z } from "zod/v4";
import { Resend } from "resend";
import { requireUserId } from "../lib/authz.js";
import { logger } from "../lib/logger.js";

const router: IRouter = Router();
const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;
const FROM = "GrowthForge Concierge <concierge@usegrowthforge.com>";

async function getPlatformOwnerEmail(): Promise<string | null> {
  try {
    const [owner] = await db.select({ email: usersTable.email }).from(usersTable).where(eq(usersTable.isOwner, true)).limit(1);
    return owner?.email ?? null;
  } catch {
    return null;
  }
}

async function requireAdmin(req: Request, res: Response, next: NextFunction): Promise<void> {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const [user] = await db.select({ role: usersTable.role, isOwner: usersTable.isOwner }).from(usersTable).where(eq(usersTable.id, userId));
  if (!user || !(user.isOwner || user.role === "super_admin" || user.role === "admin")) {
    res.status(403).json({ error: "Admin only" });
    return;
  }
  next();
}

// ── Customer: request personal onboarding ─────────────────────────────────────
router.post("/concierge/request", async (req, res): Promise<void> => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const schema = z.object({
    customerName: z.string().optional(),
    businessName: z.string().optional(),
    timezone: z.string().optional(),
    preferredAvailability: z.string().optional(),
    categories: z.array(z.string()).optional(),
    comments: z.string().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid request", details: parsed.error.issues }); return; }

  // Persist the request BEFORE sending any notifications.
  const [request] = await db.insert(conciergeRequestsTable).values({
    userId,
    customerName: parsed.data.customerName,
    businessName: parsed.data.businessName,
    timezone: parsed.data.timezone,
    preferredAvailability: parsed.data.preferredAvailability,
    categories: parsed.data.categories ? JSON.stringify(parsed.data.categories) : null,
    comments: parsed.data.comments,
    status: "new",
    notifiedOwnerAt: new Date(),
  }).returning();

  // Notify platform owner (email + in-app admin notification).
  const ownerEmail = await getPlatformOwnerEmail();
  const identity = parsed.data.businessName || parsed.data.customerName || "A customer";
  if (resend && ownerEmail) {
    await resend.emails.send({
      from: FROM,
      to: ownerEmail,
      subject: `🛎️ Onboarding requested - ${identity}`,
      html: `<p>${identity} requested personal onboarding.</p><p>Timezone: ${parsed.data.timezone ?? "-"} · Availability: ${parsed.data.preferredAvailability ?? "-"}</p>`,
    }).catch((err) => logger.warn({ err }, "Concierge: owner notification email failed"));
  }
  await db.insert(adminNotificationsTable).values({
    type: "onboarding_request",
    title: `Onboarding requested - ${identity}`,
    body: `Timezone: ${parsed.data.timezone ?? "-"} · Availability: ${parsed.data.preferredAvailability ?? "-"}`,
    link: "/admin/concierge",
  }).catch((err) => logger.warn({ err }, "Concierge: admin notification insert failed"));

  // Customer acknowledgment.
  const [customer] = await db.select({ email: usersTable.email }).from(usersTable).where(eq(usersTable.id, userId));
  if (resend && customer?.email) {
    await resend.emails.send({
      from: FROM,
      to: customer.email,
      subject: "We received your onboarding request",
      html: `<p>Thanks! Your personal onboarding request has been received. Our team will reach out to schedule a session.</p>`,
    }).catch((err) => logger.warn({ err }, "Concierge: customer acknowledgment failed"));
  }

  res.status(201).json({ ok: true, requestId: request.id });
});

// ── Customer: list own requests ───────────────────────────────────────────────
router.get("/concierge/request", async (req, res): Promise<void> => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const requests = await db.select().from(conciergeRequestsTable).where(eq(conciergeRequestsTable.userId, userId)).orderBy(desc(conciergeRequestsTable.createdAt));
  res.json({ requests });
});

// ── Admin: list requests + unread notification count ──────────────────────────
router.get("/admin/concierge", requireAdmin, async (_req, res): Promise<void> => {
  const requests = await db.select().from(conciergeRequestsTable).orderBy(desc(conciergeRequestsTable.createdAt));
  const unread = await db.select().from(adminNotificationsTable).where(eq(adminNotificationsTable.isRead, false));
  res.json({ requests, notifications: unread });
});

// ── Admin: update status + notes ──────────────────────────────────────────────
router.post("/admin/concierge/:id/status", requireAdmin, async (req, res): Promise<void> => {
  const id = parseInt(String(req.params.id ?? ""), 10);
  if (isNaN(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  const schema = z.object({
    status: z.enum(["new", "acknowledged", "scheduled", "in_progress", "completed", "cancelled"]),
    adminNotes: z.string().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; }

  const patch: Record<string, unknown> = { status: parsed.data.status };
  if (parsed.data.adminNotes != null) patch.adminNotes = parsed.data.adminNotes;
  if (parsed.data.status === "acknowledged") patch.acknowledgedAt = new Date();

  await db.update(conciergeRequestsTable).set(patch).where(eq(conciergeRequestsTable.id, id));
  res.json({ ok: true });
});

// ── Admin: acknowledge (marks notification read) ──────────────────────────────
router.post("/admin/concierge/:id/acknowledge", requireAdmin, async (req, res): Promise<void> => {
  const id = parseInt(String(req.params.id ?? ""), 10);
  if (isNaN(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  await db.update(conciergeRequestsTable).set({ status: "acknowledged", acknowledgedAt: new Date() }).where(eq(conciergeRequestsTable.id, id));
  res.json({ ok: true });
});

// ── Admin: notifications (list + mark read) ───────────────────────────────────
router.get("/admin/notifications", requireAdmin, async (_req, res): Promise<void> => {
  const notifications = await db.select().from(adminNotificationsTable).orderBy(desc(adminNotificationsTable.createdAt)).limit(100);
  const unread = notifications.filter((n) => !n.isRead).length;
  res.json({ notifications, unread });
});

router.post("/admin/notifications/:id/read", requireAdmin, async (req, res): Promise<void> => {
  const id = parseInt(String(req.params.id ?? ""), 10);
  if (isNaN(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  await db.update(adminNotificationsTable).set({ isRead: true }).where(eq(adminNotificationsTable.id, id));
  res.json({ ok: true });
});

export default router;

// ── 24h unacknowledged reminder ───────────────────────────────────────────────
export function startConciergeReminder(): void {
  const check = async () => {
    try {
      const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const overdue = await db
        .select()
        .from(conciergeRequestsTable)
        .where(and(eq(conciergeRequestsTable.status, "new"), lt(conciergeRequestsTable.createdAt, cutoff), isNull(conciergeRequestsTable.remindedAt)));
      for (const r of overdue) {
        const ownerEmail = await getPlatformOwnerEmail();
        if (resend && ownerEmail) {
          await resend.emails.send({
            from: FROM,
            to: ownerEmail,
            subject: "⏰ Unacknowledged onboarding request",
            html: `<p>Onboarding request #${r.id} from ${r.businessName ?? r.customerName ?? "a customer"} has been waiting 24+ hours without acknowledgment.</p>`,
          }).catch((err) => logger.warn({ err }, "Concierge reminder email failed"));
        }
        await db.update(conciergeRequestsTable).set({ remindedAt: new Date() }).where(eq(conciergeRequestsTable.id, r.id));
      }
    } catch (err) {
      logger.warn({ err }, "Concierge reminder job failed");
    }
  };
  setInterval(check, 60 * 60 * 1000).unref();
  void check();
}
