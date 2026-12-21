import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import { db, googleCalendarConnectionsTable, usersTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { z } from "zod/v4";
import { requireUserId } from "../lib/authz.js";
import {
  isGoogleCalendarConfigured, buildAuthUrl, exchangeCode, encryptToken,
  getConnection, getBusyIntervals, fetchCalendarProfile,
} from "../lib/googleCalendar.js";

const router: IRouter = Router();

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

// ── Connection status (admin-only) ───────────────────────────────────────────
router.get("/admin/google-calendar/status", requireAdmin, async (_req, res): Promise<void> => {
  const conn = await getConnection();
  res.json({
    configured: isGoogleCalendarConfigured(),
    connected: Boolean(conn?.refreshTokenEnc && conn?.status === "connected"),
    status: conn?.status ?? "disconnected",
    googleEmail: conn?.googleEmail ?? null,
    calendarId: conn?.calendarId ?? null,
    lastSyncAt: conn?.lastSyncAt ?? null,
    lastError: conn?.lastError ?? null,
  });
});

// ── Begin OAuth (admin-only) ──────────────────────────────────────────────────
router.get("/admin/google-calendar/authorize", requireAdmin, async (_req, res): Promise<void> => {
  if (!isGoogleCalendarConfigured()) { res.status(500).json({ error: "Google Calendar OAuth is not configured. Set GOOGLE_CALENDAR_CLIENT_ID / GOOGLE_CALENDAR_CLIENT_SECRET." }); return; }
  const state = Math.random().toString(16).slice(2);
  await db.update(googleCalendarConnectionsTable).set({ status: "connecting" });
  res.redirect(buildAuthUrl(state));
});

// ── OAuth callback (no auth - called by Google) ──────────────────────────────
router.get("/admin/google-calendar/callback", async (req, res): Promise<void> => {
  const code = String(req.query.code ?? "");
  if (!code) { res.status(400).send("Missing code"); return; }
  try {
    const tok = await exchangeCode(code);
    const profile = await fetchCalendarProfile(tok.access_token).catch(() => ({ email: "" }));
    // Upsert the single admin connection row (idempotent).
    await db.delete(googleCalendarConnectionsTable);
    await db.insert(googleCalendarConnectionsTable).values({
      googleEmail: profile.email || "onboarding@usegrowthforge.com",
      calendarId: "primary",
      accessTokenEnc: encryptToken(tok.access_token),
      refreshTokenEnc: tok.refresh_token ? encryptToken(tok.refresh_token) : undefined,
      accessExpiresAt: new Date(Date.now() + (tok.expires_in ?? 3600) * 1000),
      status: "connected",
      lastSyncAt: new Date(),
      lastError: null,
    });
    res.redirect("/admin/concierge?calendar=connected");
  } catch (err) {
    await db.update(googleCalendarConnectionsTable).set({ status: "error", lastError: String((err as Error).message) });
    res.status(500).send("Google Calendar connection failed. Return to the admin and check the error.");
  }
});

// ── Disconnect (admin-only) ───────────────────────────────────────────────────
router.post("/admin/google-calendar/disconnect", requireAdmin, async (_req, res): Promise<void> => {
  await db.delete(googleCalendarConnectionsTable);
  res.json({ ok: true });
});

// ── Real-time availability for a date (admin + booking) ──────────────────────
router.get("/admin/google-calendar/availability", requireAdmin, async (req, res): Promise<void> => {
  const schema = z.object({ date: z.string(), timeMin: z.string().optional(), timeMax: z.string().optional() });
  const parsed = schema.safeParse(req.query);
  if (!parsed.success) { res.status(400).json({ error: "date (YYYY-MM-DD) required" }); return; }
  const start = parsed.data.timeMin ? new Date(parsed.data.timeMin) : new Date(`${parsed.data.date}T00:00:00Z`);
  const end = parsed.data.timeMax ? new Date(parsed.data.timeMax) : new Date(`${parsed.data.date}T23:59:59Z`);
  try {
    const busy = await getBusyIntervals(start, end);
    res.json({ busy });
  } catch (err) {
    res.status(502).json({ error: `Calendar unavailable: ${(err as Error).message}` });
  }
});

export default router;
