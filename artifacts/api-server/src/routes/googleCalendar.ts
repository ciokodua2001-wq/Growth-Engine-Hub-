import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import { db, googleCalendarConnectionsTable, usersTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { z } from "zod/v4";
import { requireUserId } from "../lib/authz.js";
import {
  isGoogleCalendarConfigured, buildAuthUrl, exchangeCode, encryptToken,
  getConnection, getBusyIntervals, fetchCalendarProfile,
  generateOAuthState, hashState,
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

// ── Begin OAuth (admin-only) — crypto single-use state bound to admin session ─
router.get("/admin/google-calendar/authorize", requireAdmin, async (req, res): Promise<void> => {
  if (!isGoogleCalendarConfigured()) { res.status(500).json({ error: "Google Calendar OAuth is not configured. Set GOOGLE_CALENDAR_CLIENT_ID / GOOGLE_CALENDAR_CLIENT_SECRET." }); return; }
  const adminId = requireUserId(req, res);
  if (!adminId) return;
  const state = generateOAuthState();
  const [existing] = await db.select({ id: googleCalendarConnectionsTable.id }).from(googleCalendarConnectionsTable).limit(1);
  if (existing) {
    await db.update(googleCalendarConnectionsTable).set({
      status: "connecting",
      pendingState: hashState(state),
      pendingStateExpiresAt: new Date(Date.now() + 10 * 60 * 1000),
      pendingStateActorId: adminId,
    }).where(eq(googleCalendarConnectionsTable.id, existing.id));
  } else {
    await db.insert(googleCalendarConnectionsTable).values({
      googleEmail: "", status: "connecting",
      pendingState: hashState(state),
      pendingStateExpiresAt: new Date(Date.now() + 10 * 60 * 1000),
      pendingStateActorId: adminId,
    });
  }
  res.redirect(buildAuthUrl(state));
});

// ── OAuth callback (no auth - called by Google) ──────────────────────────────
router.get("/admin/google-calendar/callback", async (req, res): Promise<void> => {
  const code = String(req.query.code ?? "");
  const state = String(req.query.state ?? "");
  if (!code) { res.status(400).send("Missing code"); return; }

  const [existing] = await db.select().from(googleCalendarConnectionsTable).limit(1);
  // Single-use, expiring, hashed state validation (rejects missing/invalid/replay).
  if (!existing?.pendingState) { res.status(400).send("No pending authorization. Start again."); return; }
  if (hashState(state) !== existing.pendingState) { res.status(400).send("Invalid OAuth state."); return; }
  if (!existing.pendingStateExpiresAt || existing.pendingStateExpiresAt.getTime() < Date.now()) {
    res.status(400).send("Authorization expired. Start again.");
    return;
  }
  // Clear the state immediately (single-use) before any further work.
  await db.update(googleCalendarConnectionsTable).set({ pendingState: null, pendingStateExpiresAt: null }).where(eq(googleCalendarConnectionsTable.id, existing.id));

  try {
    const tok = await exchangeCode(code);
    // Verify the ACTUAL connected Google account identity (no hardcoded fallback).
    const profile = await fetchCalendarProfile(tok.access_token);
    if (!profile.email) {
      throw new Error("Could not verify the connected Google account identity.");
    }
    const expected = process.env.GOOGLE_CALENDAR_EXPECTED_EMAIL?.trim();
    if (expected && profile.email.toLowerCase() !== expected.toLowerCase()) {
      throw new Error(`Connected account ${profile.email} does not match expected onboarding account ${expected}.`);
    }

    // Preserve any existing working connection until this replacement is fully
    // validated (exchange + identity succeeded above). Update in place, no delete.
    const next: Record<string, unknown> = {
      googleEmail: profile.email,
      calendarId: "primary",
      accessTokenEnc: encryptToken(tok.access_token),
      refreshTokenEnc: existing.refreshTokenEnc, // keep old refresh unless a new one returned
      accessExpiresAt: new Date(Date.now() + (tok.expires_in ?? 3600) * 1000),
      status: "connected",
      lastSyncAt: new Date(),
      lastError: null,
      pendingState: null,
    };
    if (tok.refresh_token) next.refreshTokenEnc = encryptToken(tok.refresh_token);
    await db.update(googleCalendarConnectionsTable).set(next).where(eq(googleCalendarConnectionsTable.id, existing.id));
    res.redirect("/admin/concierge?calendar=connected");
  } catch (err) {
    await db.update(googleCalendarConnectionsTable).set({ status: "error", lastError: String((err as Error).message) }).where(eq(googleCalendarConnectionsTable.id, existing.id));
    res.status(500).send(`Google Calendar connection failed: ${(err as Error).message}`);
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
