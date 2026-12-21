import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import { db } from "@workspace/db";
import { conciergeRequestsTable, adminNotificationsTable, usersTable, onboardingPreferencesTable, onboardingAuditLogTable, onboardingAvailabilityTable } from "@workspace/db";
import { eq, desc, and, lt, isNull, count, isNotNull, inArray } from "drizzle-orm";
import { z } from "zod/v4";
import { Resend } from "resend";
import { requireUserId } from "../lib/authz.js";
import { getConnection, createMeetEvent, deleteEvent, getBusyIntervals, getEventMeetLinkWithRetry } from "../lib/googleCalendar.js";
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

// ── Onboarding entitlements (server-side, never client-trusted) ──────────────
const ELIGIBLE_PLANS = new Set(["growth", "agency"]);
const SESSION_DURATION: Record<string, number> = { growth: 30, agency: 45 };

export function generateOnboardingReference(): string {
  const hex = Math.random().toString(16).slice(2, 8).toUpperCase();
  return `GF-ONB-${new Date().getFullYear()}-${hex}`;
}

/** One complimentary COMPLETED session per eligible subscription. Renewal and
 *  multiple projects never replenish or multiply the entitlement; the completed
 *  count is the single source of truth. */
export async function resolveOnboardingEntitlement(userId: string) {
  const [user] = await db.select({ plan: usersTable.plan }).from(usersTable).where(eq(usersTable.id, userId));
  const plan = user?.plan ?? "";
  const eligible = ELIGIBLE_PLANS.has(plan);
  const [rows] = await db
    .select({ n: count() })
    .from(conciergeRequestsTable)
    .where(and(eq(conciergeRequestsTable.userId, userId), eq(conciergeRequestsTable.status, "completed")));
  const completedCount = rows?.n ?? 0;
  return { eligible, plan, durationMinutes: SESSION_DURATION[plan] ?? 30, completedCount, canBook: eligible && completedCount < 1 };
}

// ── Customer: persist invitation preference server-side (cross-device) ────────
router.post("/concierge/preference", async (req, res): Promise<void> => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const schema = z.object({ dismissed: z.enum(["remind_later", "self_setup", "none"]) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid preference" }); return; }
  const remindAfter = parsed.data.dismissed === "remind_later" ? new Date(Date.now() + 7 * 24 * 3600 * 1000) : null;
  await db.insert(onboardingPreferencesTable)
    .values({ userId, dismissed: parsed.data.dismissed, remindAfter, updatedAt: new Date() })
    .onConflictDoUpdate({ target: onboardingPreferencesTable.userId, set: { dismissed: parsed.data.dismissed, remindAfter, updatedAt: new Date() } });
  res.json({ ok: true });
});

router.get("/concierge/entitlement", async (req, res): Promise<void> => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  res.json(await resolveOnboardingEntitlement(userId));
});

// ── Customer: request personal onboarding ─────────────────────────────────────
/** Server-side revalidation of a chosen appointment slot against admin
 *  availability + existing bookings + Google free/busy + day/week caps. */
async function validateAppointmentSlot(start: Date, durationMinutes: number): Promise<{ ok: boolean; reason?: string }> {
  const now = Date.now();
  if (start.getTime() < now) return { ok: false, reason: "Appointment is in the past." };
  const av = await getAvailability();
  if (av.paused || av.vacationMode) return { ok: false, reason: av.pausedMessage || "Bookings are currently paused." };

  // Local date + weekday in the admin timezone.
  const dateStr = new Intl.DateTimeFormat("en-CA", { timeZone: av.adminTimezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(start);
  const [yy, mm, dd] = dateStr.split("-").map(Number);
  const weekday = new Date(Date.UTC(yy, mm - 1, dd)).getUTCDay();
  const weekdays = (av.weekdays || "2,3,4").split(",").map(Number);
  if (!weekdays.includes(weekday)) return { ok: false, reason: "No availability on that day." };
  let blocked: string[] = []; try { blocked = JSON.parse(av.blockedDates || "[]"); } catch {}
  if (blocked.includes(dateStr)) return { ok: false, reason: "That date is unavailable." };

  if (start.getTime() < now + (av.minNoticeHours ?? 24) * 3600_000) return { ok: false, reason: "That slot is within the minimum notice window." };
  if (start.getTime() > now + (av.maxAdvanceDays ?? 14) * 24 * 3600_000) return { ok: false, reason: "That slot is beyond the booking window." };

  const end = new Date(start.getTime() + durationMinutes * 60_000);
  const conn = await getConnection();
  if (conn?.refreshTokenEnc && conn.status === "connected") {
    try {
      const busy = await getBusyIntervals(new Date(start.getTime() - (av.bufferMinutes ?? 15) * 60_000), new Date(end.getTime() + (av.bufferMinutes ?? 15) * 60_000));
      if (busy.some((b) => new Date(b.start) < end && new Date(b.end) > start)) return { ok: false, reason: "That slot conflicts with the host's calendar." };
    } catch (err) {
      return { ok: false, reason: `Calendar unavailable: ${(err as Error).message}` };
    }
  }

  // Existing active bookings in the same day/week count toward caps.
  const dayStart = new Date(Date.UTC(yy, mm - 1, dd)); const dayEnd = new Date(dayStart.getTime() + 24 * 3600_000);
  const active = await db.select({ appointmentAt: conciergeRequestsTable.appointmentAt, durationMinutes: conciergeRequestsTable.durationMinutes }).from(conciergeRequestsTable)
    .where(and(isNotNull(conciergeRequestsTable.appointmentAt), inArray(conciergeRequestsTable.status, ["awaiting_confirmation", "confirmed", "requested"])));
  const sameDay = active.filter((r) => r.appointmentAt && r.appointmentAt >= dayStart && r.appointmentAt < dayEnd);
  if (sameDay.length >= (av.maxPerDay ?? 3)) return { ok: false, reason: "That day is fully booked." };
  const weekStart = new Date(dayStart.getTime() - weekday * 24 * 3600_000);
  const weekEnd = new Date(weekStart.getTime() + 7 * 24 * 3600_000);
  const sameWeek = active.filter((r) => r.appointmentAt && r.appointmentAt >= weekStart && r.appointmentAt < weekEnd);
  if (sameWeek.length >= (av.maxPerWeek ?? 9)) return { ok: false, reason: "That week is fully booked." };

  // Concurrency: interval-overlap protection using each appointment's own
  // duration + the configured buffer, so overlapping start times (not just
  // identical ones) are rejected regardless of differing durations.
  const buffer = av.bufferMinutes ?? 15;
  const s = start.getTime() - buffer * 60_000;
  const e = end.getTime() + buffer * 60_000;
  const overlaps = active.some((r) => {
    if (!r.appointmentAt) return false;
    const rs = r.appointmentAt.getTime();
    const re = rs + (r.durationMinutes ?? durationMinutes) * 60_000;
    return rs < e && re > s;
  });
  if (overlaps) return { ok: false, reason: "That slot overlaps another appointment. Please pick another." };
  return { ok: true };
}

/** Centralised, validated confirmation: creates the calendar event, persists
 *  the event id immediately, then retrieves a real Meet link with bounded
 *  retries. Throws if no valid link is produced — never returns an empty one. */
async function confirmWithValidatedEvent(input: {
  requestId: number; summary: string; description: string; start: Date; end: Date; timeZone: string; attendeeEmail?: string;
}): Promise<{ eventId: string; meetLink: string }> {
  const { eventId, meetLink } = await createMeetEvent(input);
  if (meetLink && /^https:\/\/meet\.google\.com\//.test(meetLink)) return { eventId, meetLink };
  // Conference generation is async on Google's side: retain eventId, then retry.
  await db.update(conciergeRequestsTable).set({ eventId }).where(eq(conciergeRequestsTable.id, input.requestId));
  const link = await getEventMeetLinkWithRetry(eventId);
  return { eventId, meetLink: link };
}

router.post("/concierge/request", async (req, res): Promise<void> => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const schema = z.object({
    customerName: z.string().optional(),
    businessName: z.string().optional(),
    timezone: z.string().optional(),
    preferredAvailability: z.string().optional(),
    categories: z.array(z.string()).max(3).optional(),
    comments: z.string().max(1000).optional(),
    projectId: z.number().int().optional(),
    website: z.string().max(200).optional(),
    appointmentAt: z.string().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid request", details: parsed.error.issues }); return; }

  // Server-side entitlement enforcement: one complimentary COMPLETED session per
  // eligible subscription. No client value is trusted.
  const entitlement = await resolveOnboardingEntitlement(userId);
  if (!entitlement.eligible) { res.status(403).json({ error: "Personal onboarding is included with Growth and Agency plans." }); return; }
  if (!entitlement.canBook) { res.status(409).json({ error: "Your complimentary onboarding session has already been completed." }); return; }

  // Prevent duplicate ACTIVE bookings for the same customer.
  const [existing] = await db.select({ id: conciergeRequestsTable.id }).from(conciergeRequestsTable)
    .where(and(
      eq(conciergeRequestsTable.userId, userId),
      eq(conciergeRequestsTable.status, "confirmed"),
    )).limit(1);
  if (existing) { res.status(409).json({ error: "You already have a confirmed onboarding session." }); return; }

  const [customerProfile] = await db.select({ email: usersTable.email }).from(usersTable).where(eq(usersTable.id, userId));

  // Validate the chosen appointment slot (server-derived duration, never client-supplied).
  let appointmentAt: Date | null = null;
  let initialStatus: string = "requested";
  if (parsed.data.appointmentAt) {
    appointmentAt = new Date(parsed.data.appointmentAt);
    if (isNaN(appointmentAt.getTime())) { res.status(400).json({ error: "Invalid appointmentAt" }); return; }
    const v = await validateAppointmentSlot(appointmentAt, entitlement.durationMinutes);
    if (!v.ok) { res.status(409).json({ error: v.reason ?? "That appointment slot is unavailable." }); return; }
    initialStatus = "awaiting_confirmation";
  }

  // Persist the request BEFORE sending any notifications.
  const [request] = await db.insert(conciergeRequestsTable).values({
    userId,
    reference: generateOnboardingReference(),
    plan: entitlement.plan,
    durationMinutes: entitlement.durationMinutes,
    customerName: parsed.data.customerName ?? null,
    businessName: parsed.data.businessName,
    email: customerProfile?.email ?? null,
    timezone: parsed.data.timezone,
    preferredAvailability: parsed.data.preferredAvailability,
    projectId: parsed.data.projectId,
    website: parsed.data.website,
    categories: parsed.data.categories ? JSON.stringify(parsed.data.categories) : null,
    comments: parsed.data.comments,
    appointmentAt,
    status: initialStatus,
  }).returning();

  // Auto-confirm when configured and possible (creates the real Meet event).
  const avForAuto = await getAvailability();
  if (appointmentAt && avForAuto.autoConfirm) {
    const conn = await getConnection();
    if (conn?.refreshTokenEnc && conn.status === "connected") {
      try {
        const ev = await confirmWithValidatedEvent({
          requestId: request.id,
          summary: `GrowthForge Onboarding - ${parsed.data.businessName || parsed.data.customerName || "Customer"}`,
          description: `Personal onboarding (${entitlement.plan}). Ref ${request.reference ?? ""}`,
          start: appointmentAt, end: new Date(appointmentAt.getTime() + entitlement.durationMinutes * 60_000),
          timeZone: avForAuto.adminTimezone ?? "America/Edmonton",
          attendeeEmail: customerProfile?.email ?? undefined,
        });
        await db.update(conciergeRequestsTable).set({ status: "confirmed", eventId: ev.eventId, meetLink: ev.meetLink, confirmedAt: new Date() }).where(eq(conciergeRequestsTable.id, request.id));
        request.status = "confirmed"; (request as Record<string, unknown>).meetLink = ev.meetLink;
      } catch (err) {
        // Never confirm without a valid Meet link; surface for admin intervention.
        await db.update(conciergeRequestsTable).set({ status: "action_required", adminNotes: `[Auto-confirm failed: ${(err as Error).message}]` }).where(eq(conciergeRequestsTable.id, request.id));
        request.status = "action_required"; // return the actual persisted status to the customer
      }
    }
  }

  // Notify platform owner (email + in-app admin notification).
  const ownerEmail = await getPlatformOwnerEmail();
  const identity = parsed.data.businessName || parsed.data.customerName || "A customer";
  const apptSummary = appointmentAt
    ? `Appointment: ${appointmentAt.toLocaleString("en-US", { timeZone: parsed.data.timezone ?? "UTC", dateStyle: "medium", timeStyle: "short" })} (${entitlement.durationMinutes} min)`
    : "No appointment time selected.";
  if (resend && ownerEmail) {
    await resend.emails.send({
      from: FROM,
      to: ownerEmail,
      subject: `🛎️ Onboarding requested - ${identity}`,
      html: `<p>${identity} requested personal onboarding.</p><p>${apptSummary}</p><p>Time zone: ${parsed.data.timezone ?? "-"} · Tier: ${entitlement.plan}</p>`,
    }).catch((err) => logger.warn({ err }, "Concierge: owner notification email failed"));
  }
  await db.insert(adminNotificationsTable).values({
    type: "onboarding_request",
    title: `Onboarding requested - ${identity}`,
    body: `${apptSummary} · Time zone: ${parsed.data.timezone ?? "-"} · Tier: ${entitlement.plan}`,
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

  res.status(201).json(serializeCustomerRequest(request as unknown as Record<string, unknown>));
});

// ── Customer: list own requests ───────────────────────────────────────────────
/**
 * Customer-safe serializer: returns ONLY fields a customer legitimately needs.
 * Explicitly excludes private admin notes, internal diagnostic info, calendar
 * sync errors, admin-only metadata and internal provider identifiers (eventId).
 */
/** Server-authoritative timezone conversion using the process's own IANA data
 *  (authoritative even when a client browser's ICU is outdated). */
function formatRangeInTz(iso: string | Date | null, durationMinutes: number, tz: string): string {
  if (!iso) return "—";
  const start = iso instanceof Date ? iso : new Date(iso);
  const end = new Date(start.getTime() + (durationMinutes || 30) * 60_000);
  const fmt = (d: Date) => new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(d);
  return `${fmt(start)} – ${fmt(end)}`;
}

function serializeCustomerRequest(r: Record<string, unknown>): Record<string, unknown> {
  return {
    id: r.id,
    reference: r.reference,
    status: r.status,
    plan: r.plan,
    durationMinutes: r.durationMinutes,
    customerName: r.customerName,
    businessName: r.businessName,
    timezone: r.timezone,
    appointmentAt: r.appointmentAt,
    localRange: formatRangeInTz(r.appointmentAt as (string | Date | null), (r.durationMinutes as number) ?? 30, (r.timezone as string) || "UTC"),
    meetLink: r.meetLink,
    categories: r.categories,
    comments: r.comments,
    website: r.website,
    projectId: r.projectId,
    confirmedAt: r.confirmedAt,
    completedAt: r.completedAt,
    createdAt: r.createdAt,
  };
}

router.get("/concierge/request", async (req, res): Promise<void> => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const requests = await db.select().from(conciergeRequestsTable).where(eq(conciergeRequestsTable.userId, userId)).orderBy(desc(conciergeRequestsTable.createdAt));
  res.json({ requests: requests.map((r) => serializeCustomerRequest(r as unknown as Record<string, unknown>)) });
});

// ── Admin: list requests + unread notification count ──────────────────────────
router.get("/admin/concierge", requireAdmin, async (_req, res): Promise<void> => {
  const requests = await db.select().from(conciergeRequestsTable).orderBy(desc(conciergeRequestsTable.createdAt));
  const unread = await db.select().from(adminNotificationsTable).where(eq(adminNotificationsTable.isRead, false));
  const av = await getAvailability();
  const adminTz = av.adminTimezone ?? "America/Edmonton";
  const withTimes = requests.map((r) => ({
    ...r,
    adminTz,
    adminLocalRange: formatRangeInTz(r.appointmentAt, r.durationMinutes ?? 30, adminTz),
    customerLocalRange: formatRangeInTz(r.appointmentAt, r.durationMinutes ?? 30, r.timezone || "UTC"),
  }));
  res.json({ requests: withTimes, notifications: unread });
});

// ── Admin: update status + notes ──────────────────────────────────────────────
router.post("/admin/concierge/:id/status", requireAdmin, async (req, res): Promise<void> => {
  const id = parseInt(String(req.params.id ?? ""), 10);
  if (isNaN(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  const schema = z.object({
    status: z.enum(["requested", "awaiting_confirmation", "confirmed", "reschedule_requested", "completed", "cancelled", "no_show", "action_required"]).optional(),
    adminNotes: z.string().optional(),
    meetLink: z.string().optional(),
    appointmentAt: z.string().optional(),
    cancelledReason: z.string().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; }

  const [row] = await db.select().from(conciergeRequestsTable).where(eq(conciergeRequestsTable.id, id));
  if (!row) { res.status(404).json({ error: "Not found" }); return; }

  const patch: Record<string, unknown> = {};
  if (parsed.data.status != null) patch.status = parsed.data.status;
  if (parsed.data.adminNotes != null) patch.adminNotes = parsed.data.adminNotes;
  if (parsed.data.meetLink != null) patch.meetLink = parsed.data.meetLink;
  if (parsed.data.appointmentAt != null) patch.appointmentAt = new Date(parsed.data.appointmentAt);
  if (parsed.data.cancelledReason != null) patch.cancelledReason = parsed.data.cancelledReason;
  if (parsed.data.status === "completed") patch.completedAt = new Date();

  // Confirmation is NEVER fabricated: a legitimate calendar event + Meet link
  // must be established before the appointment is marked confirmed.
  if (parsed.data.status === "confirmed") {
    const start = parsed.data.appointmentAt ? new Date(parsed.data.appointmentAt) : (row.appointmentAt ?? null);
    if (!start) { res.status(400).json({ error: "appointmentAt is required to confirm" }); return; }

    const conn = await getConnection();
    if (conn?.refreshTokenEnc && conn.status === "connected") {
      try {
        const dur = row.durationMinutes ?? 30;
        const end = new Date(start.getTime() + dur * 60000);
        // Availability check BEFORE confirmation. A Calendar API error is
        // surfaced (never treated as an empty/free calendar).
        const busy = await getBusyIntervals(start, end);
        if (busy.some((b) => new Date(b.start) < end && new Date(b.end) > start)) {
          patch.status = "action_required";
          patch.adminNotes = (parsed.data.adminNotes ?? "") + "\n[Availability conflict: owner calendar is busy for this slot]";
          res.status(409).json({ error: "Owner calendar is busy for this slot - appointment NOT confirmed." });
          await db.update(conciergeRequestsTable).set(patch).where(eq(conciergeRequestsTable.id, id));
          return;
        }
        const ev = await confirmWithValidatedEvent({
          requestId: id,
          summary: `GrowthForge Onboarding - ${row.businessName || row.customerName || "Customer"}`,
          description: `Personal onboarding (${row.plan ?? "Growth/Agency"}). Ref ${row.reference ?? ""}`,
          start, end,
          timeZone: row.timezone || "America/Edmonton",
          attendeeEmail: row.email || undefined,
        });
        patch.eventId = ev.eventId;
        patch.meetLink = ev.meetLink;
        patch.confirmedAt = new Date();
      } catch (err) {
        // Calendar event failed: keep unconfirmed + surface action_required.
        patch.status = "action_required";
        patch.adminNotes = (parsed.data.adminNotes ?? "") + `\n[Calendar error: ${(err as Error).message}]`;
        res.status(502).json({ error: "Calendar event creation failed - appointment NOT confirmed." });
        await db.update(conciergeRequestsTable).set(patch).where(eq(conciergeRequestsTable.id, id));
        return;
      }
    } else {
      // Manual fallback: only confirm if the admin supplied a real Meet link.
      if (!parsed.data.meetLink || !/^https:\/\/meet\.google\.com\//.test(parsed.data.meetLink)) {
        patch.status = "awaiting_confirmation";
        res.status(409).json({ error: "Calendar not connected - provide a Google Meet link to confirm, or keep awaiting confirmation." });
        await db.update(conciergeRequestsTable).set(patch).where(eq(conciergeRequestsTable.id, id));
        return;
      }
      patch.confirmedAt = new Date();
    }
  }

  // Cancellation removes the Google Calendar event so no stale invite remains.
  // Deletion failure is NEVER swallowed: retain eventId for durable retry + notify admin.
  if (parsed.data.status === "cancelled" && row.eventId) {
    try {
      await deleteEvent(row.eventId);
      patch.eventId = null;
    } catch (err) {
      logger.warn({ err, eventId: row.eventId }, "Concierge: calendar deletion failed on cancel (retained for retry)");
      patch.eventId = row.eventId; // retain identifier until deletion is verified
      await db.insert(adminNotificationsTable).values({
        type: "onboarding_request",
        title: `⚠️ Calendar sync failed - ${row.businessName || row.customerName || "appointment"}`,
        body: `Google Calendar event ${row.eventId} could not be deleted. Reconnect calendar and retry cancellation to avoid a stale invite.`,
        link: "/admin/concierge",
      }).catch(() => {});
    }
  }

  await db.update(conciergeRequestsTable).set(patch).where(eq(conciergeRequestsTable.id, id));
  res.json({ ok: true });
});

// ── Admin: acknowledge (marks notification read) ──────────────────────────────
router.post("/admin/concierge/:id/acknowledge", requireAdmin, async (req, res): Promise<void> => {
  const id = parseInt(String(req.params.id ?? ""), 10);
  if (isNaN(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  // Mark the request as seen without mutating the lifecycle status.
  await db.update(conciergeRequestsTable).set({ acknowledgedAt: new Date() }).where(eq(conciergeRequestsTable.id, id));
  res.json({ ok: true });
});

// ── Admin: grant an exceptional additional session (audited) ─────────────────
router.post("/admin/concierge/:id/grant-session", requireAdmin, async (req, res): Promise<void> => {
  const adminId = requireUserId(req, res);
  if (!adminId) return;
  const id = parseInt(String(req.params.id ?? ""), 10);
  if (isNaN(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  const schema = z.object({ reason: z.string().max(500).optional() });
  const parsed = schema.safeParse(req.body);
  const [target] = await db.select({ userId: conciergeRequestsTable.userId }).from(conciergeRequestsTable).where(eq(conciergeRequestsTable.id, id));
  if (!target) { res.status(404).json({ error: "Not found" }); return; }

  // Re-open entitlement: clear completion so the customer can book again.
  await db.update(conciergeRequestsTable).set({ status: "requested", completedAt: null, confirmedAt: null }).where(eq(conciergeRequestsTable.id, id));
  await db.insert(onboardingAuditLogTable).values({
    actorId: adminId, userId: target.userId, action: "grant_session",
    reason: parsed.success ? parsed.data.reason : undefined,
  });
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
// ── Onboarding availability (admin) ──────────────────────────────────────────
const AVAILABILITY_DEFAULTS = {
  adminTimezone: "America/Edmonton", weekdays: "2,3,4", startTime: "10:00",
  endTime: "14:00", bufferMinutes: 15, minNoticeHours: 24, maxAdvanceDays: 14,
  maxPerDay: 3, maxPerWeek: 9, paused: false, vacationMode: false,
  pausedMessage: "", blockedDates: "[]", autoConfirm: false,
};

async function getAvailability() {
  const [row] = await db.select().from(onboardingAvailabilityTable).limit(1);
  return row ?? AVAILABILITY_DEFAULTS;
}

router.get("/admin/onboarding/availability", requireAdmin, async (_req, res): Promise<void> => {
  res.json(await getAvailability());
});

router.post("/admin/onboarding/availability", requireAdmin, async (req, res): Promise<void> => {
  const schema = z.object({
    adminTimezone: z.string().optional(),
    weekdays: z.string().optional(),
    startTime: z.string().optional(),
    endTime: z.string().optional(),
    bufferMinutes: z.number().int().min(0).max(120).optional(),
    minNoticeHours: z.number().int().min(0).max(168).optional(),
    maxAdvanceDays: z.number().int().min(1).max(90).optional(),
    maxPerDay: z.number().int().min(1).max(20).optional(),
    maxPerWeek: z.number().int().min(1).max(100).optional(),
    paused: z.boolean().optional(),
    vacationMode: z.boolean().optional(),
    pausedMessage: z.string().max(300).optional(),
    blockedDates: z.string().optional(),
    autoConfirm: z.boolean().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; }
  const data = parsed.data as Record<string, unknown>;
  const [existing] = await db.select().from(onboardingAvailabilityTable).limit(1);
  if (existing) {
    await db.update(onboardingAvailabilityTable).set({ ...data, updatedAt: new Date() }).where(eq(onboardingAvailabilityTable.id, existing.id));
  } else {
    await db.insert(onboardingAvailabilityTable).values({ id: 1, ...data } as never);
  }
  res.json({ ok: true });
});

// ── Customer availability: compute slots from admin config + Google free/busy ─
function tzOffsetMinutes(timeZone: string, date: Date): number {
  try {
    // Robust DST-aware offset: render the wall-clock time in the target zone,
    // then interpret it as UTC and diff against the real UTC instant. (The
    // timeZoneName:"shortOffset" form is unreliable across ICU builds.)
    const dtf = new Intl.DateTimeFormat("en-CA", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
    });
    const parts: Record<string, string> = {};
    for (const p of dtf.formatToParts(date)) parts[p.type] = p.value;
    const asUTC = Date.UTC(
      Number(parts.year), Number(parts.month) - 1, Number(parts.day),
      Number(parts.hour), Number(parts.minute), Number(parts.second),
    );
    return Math.round((asUTC - date.getTime()) / 60000);
  } catch {
    return 0;
  }
}

router.get("/concierge/availability", async (req, res): Promise<void> => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const schema = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), durationMinutes: z.coerce.number().int().min(15).max(120).default(30), timezone: z.string().optional() });
  const parsed = schema.safeParse(req.query);
  if (!parsed.success) { res.status(400).json({ error: "date (YYYY-MM-DD) required" }); return; }

  const av = await getAvailability();
  const custTz = parsed.data.timezone || "UTC";
  const blocked = (() => { try { return JSON.parse(av.blockedDates || "[]") as string[]; } catch { return []; } })();
  if (av.paused || av.vacationMode) {
    res.json({ slots: [], reason: av.pausedMessage || "Onboarding bookings are currently paused." });
    return;
  }
  if (blocked.includes(parsed.data.date)) { res.json({ slots: [], reason: "This date is unavailable." }); return; }

  const day = new Date(`${parsed.data.date}T00:00:00Z`).getUTCDay(); // weekday of the date
  const weekdays = (av.weekdays || "2,3,4").split(",").map(Number);
  if (!weekdays.includes(day)) { res.json({ slots: [], reason: "No availability on this day." }); return; }

  const now = Date.now();
  const minStart = now + (av.minNoticeHours ?? 24) * 3600_000;
  const maxStart = now + (av.maxAdvanceDays ?? 14) * 24 * 3600_000;

  const offset = tzOffsetMinutes(av.adminTimezone ?? "America/Edmonton", new Date(`${parsed.data.date}T12:00:00Z`));
  const [sh, sm] = (av.startTime ?? "10:00").split(":").map(Number);
  const [eh, em] = (av.endTime ?? "14:00").split(":").map(Number);
  const duration = parsed.data.durationMinutes;
  const buffer = av.bufferMinutes ?? 15;
  const step = duration + buffer;
  const slots: { start: string; end: string; localTime: string; customerLocalTime?: string }[] = [];
  const dayStartUtc = Date.UTC(new Date(`${parsed.data.date}T00:00:00Z`).getUTCFullYear(), new Date(`${parsed.data.date}T00:00:00Z`).getUTCMonth(), new Date(`${parsed.data.date}T00:00:00Z`).getUTCDate());
  for (let t = sh * 60 + sm; t + duration <= eh * 60 + em; t += step) {
    const startMs = dayStartUtc + (t - offset) * 60_000;
    if (startMs < minStart || startMs > maxStart) continue;
    slots.push({
      start: new Date(startMs).toISOString(),
      end: new Date(startMs + duration * 60_000).toISOString(),
      localTime: `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`,
      customerLocalTime: new Intl.DateTimeFormat("en-US", { timeZone: custTz, hour: "numeric", minute: "2-digit" }).format(new Date(startMs)),
    });
  }

  // Remove slots conflicting with Google Calendar busy periods.
  const conn = await getConnection();
  if (conn?.refreshTokenEnc && conn.status === "connected") {
    try {
      const dayStart = new Date(dayStartUtc);
      const dayEnd = new Date(dayStartUtc + 24 * 3600_000);
      const busy = await getBusyIntervals(dayStart, dayEnd);
      const free = slots.filter((s) => {
        const ss = new Date(s.start).getTime(), se = new Date(s.end).getTime();
        return !busy.some((b) => new Date(b.start).getTime() < se && new Date(b.end).getTime() > ss);
      });
      res.json({ slots: free, timeZone: av.adminTimezone, customerTimezone: custTz });
      return;
    } catch (err) {
      // Provider error must NOT look like "everything free".
      res.status(502).json({ error: `Availability unavailable: ${(err as Error).message}` });
      return;
    }
  }
  res.json({ slots, timeZone: av.adminTimezone, customerTimezone: custTz });
});

export function startConciergeReminder(): void {
  const check = async () => {
    try {
      const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const overdue = await db
        .select()
        .from(conciergeRequestsTable)
        .where(and(eq(conciergeRequestsTable.status, "requested"), lt(conciergeRequestsTable.createdAt, cutoff), isNull(conciergeRequestsTable.remindedAt)));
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
