import { createCipheriv, createDecipheriv, randomBytes, createHash } from "crypto";
import { db, googleCalendarConnectionsTable } from "@workspace/db";
import { eq } from "drizzle-orm";

const OAUTH_BASE = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const CALENDAR_BASE = "https://www.googleapis.com/calendar/v3";

// Least-privilege: calendar.events grants read/write of events + free/busy in the
// connected calendar WITHOUT full read/write of all calendar settings/shares.
// openid/email/profile are identity scopes used to verify the connected account.
const SCOPES = ["openid", "email", "profile", "https://www.googleapis.com/auth/calendar.events", "https://www.googleapis.com/auth/calendar.freebusy"];

function cfg() {
  return {
    clientId: process.env.GOOGLE_CALENDAR_CLIENT_ID ?? "",
    clientSecret: process.env.GOOGLE_CALENDAR_CLIENT_SECRET ?? "",
    redirectUri: process.env.GOOGLE_CALENDAR_REDIRECT_URI ?? "https://dev.usegrowthforge.com/api/admin/google-calendar/callback",
  };
}

export function isGoogleCalendarConfigured(): boolean {
  const c = cfg();
  return Boolean(c.clientId && c.clientSecret);
}

/** AES-256-GCM encryption of refresh/access tokens at rest. */
function encryptionKey(): Buffer {
  const raw = process.env.CALENDAR_TOKEN_ENCRYPTION_KEY;
  if (raw) return createHash("sha256").update(raw).digest(); // 32 bytes
  // DEV-only deterministic fallback; production MUST set the env key.
  return createHash("sha256").update("growthforge-dev-calendar-key").digest();
}

export function encryptToken(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64")}.${tag.toString("base64")}.${enc.toString("base64")}`;
}

export function decryptToken(payload: string): string {
  const [ivB64, tagB64, dataB64] = payload.split(".");
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(dataB64, "base64")), decipher.final()]).toString("utf8");
}

/** Cryptographically secure, single-use OAuth state. */
export function generateOAuthState(): string {
  return randomBytes(32).toString("hex");
}

/** Hash the state before persisting so a DB leak cannot forge callbacks. */
export function hashState(state: string): string {
  return createHash("sha256").update(state).digest("hex");
}

/** Build the administrator-only OAuth authorization URL. */
export function buildAuthUrl(state: string): string {
  const c = cfg();
  const params = new URLSearchParams({
    client_id: c.clientId,
    redirect_uri: c.redirectUri,
    response_type: "code",
    access_type: "offline", // force refresh token
    prompt: "consent",
    scope: SCOPES.join(" "),
    state,
  });
  return `${OAUTH_BASE}?${params.toString()}`;
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
}

export async function exchangeCode(code: string): Promise<TokenResponse> {
  const c = cfg();
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code, client_id: c.clientId, client_secret: c.clientSecret,
      redirect_uri: c.redirectUri, grant_type: "authorization_code",
    }),
  });
  if (!res.ok) { const t = await res.text(); throw new Error(`Google token exchange failed: ${res.status} ${t.slice(0, 200)}`); }
  return res.json() as Promise<TokenResponse>;
}

async function refreshAccessToken(refreshToken: string): Promise<TokenResponse> {
  const c = cfg();
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: c.clientId, client_secret: c.clientSecret,
      refresh_token: refreshToken, grant_type: "refresh_token",
    }),
  });
  if (!res.ok) throw new Error(`Google token refresh failed: ${res.status}`);
  return res.json() as Promise<TokenResponse>;
}

/** Get the single admin connection row. */
export async function getConnection() {
  const [row] = await db.select().from(googleCalendarConnectionsTable).orderBy(googleCalendarConnectionsTable.id).limit(1);
  return row ?? null;
}

/** Return a fresh access token for the stored connection (auto-refreshing). */
async function getAccessToken(): Promise<string> {
  const conn = await getConnection();
  if (!conn?.refreshTokenEnc) throw new Error("Google Calendar is not connected");
  if (conn.accessTokenEnc && conn.accessExpiresAt && conn.accessExpiresAt.getTime() > Date.now() + 60_000) {
    return decryptToken(conn.accessTokenEnc);
  }
  const tok = await refreshAccessToken(decryptToken(conn.refreshTokenEnc));
  await db.update(googleCalendarConnectionsTable).set({
    accessTokenEnc: encryptToken(tok.access_token),
    accessExpiresAt: new Date(Date.now() + (tok.expires_in ?? 3600) * 1000),
    lastSyncAt: new Date(), status: "connected", lastError: null,
  }).where(eq(googleCalendarConnectionsTable.id, conn.id));
  return tok.access_token;
}

/** Free/busy availability for a time window. Returns busy intervals (UTC). */
export async function getBusyIntervals(start: Date, end: Date): Promise<{ start: string; end: string }[]> {
  const token = await getAccessToken();
  const conn = await getConnection();
  const res = await fetch(`${CALENDAR_BASE}/freeBusy`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      timeMin: start.toISOString(),
      timeMax: end.toISOString(),
      items: [{ id: conn?.calendarId || "primary" }],
    }),
  });
  if (!res.ok) throw new Error(`Google freeBusy failed: ${res.status}`);
  const data = (await res.json()) as {
    calendars?: Record<string, { busy?: { start: string; end: string }[]; errors?: { reason: string }[] }>;
  };
  // A 200 response can still carry calendar-specific errors. Missing calendar
  // data or an error entry is a provider failure, NOT "no busy time".
  if (!data.calendars || Object.keys(data.calendars).length === 0) {
    throw new Error("Google freeBusy returned no calendar data (provider error).");
  }
  const cal = Object.values(data.calendars)[0];
  if (cal?.errors?.length) {
    throw new Error(`Google freeBusy error: ${cal.errors[0]?.reason ?? "unknown"}`);
  }
  return cal?.busy ?? [];
}

/** Create a calendar event with a unique Google Meet conference. */
export async function createMeetEvent(input: {
  summary: string;
  description: string;
  start: Date;
  end: Date;
  timeZone: string;
  attendeeEmail?: string;
}): Promise<{ eventId: string; meetLink: string }> {
  const token = await getAccessToken();
  const conn = await getConnection();
  const res = await fetch(`${CALENDAR_BASE}/calendars/${encodeURIComponent(conn?.calendarId || "primary")}/events?conferenceDataVersion=1`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      summary: input.summary,
      description: input.description,
      start: { dateTime: input.start.toISOString(), timeZone: input.timeZone },
      end: { dateTime: input.end.toISOString(), timeZone: input.timeZone },
      attendees: input.attendeeEmail ? [{ email: input.attendeeEmail }] : [],
      conferenceData: {
        createRequest: { requestId: randomBytes(16).toString("hex"), conferenceSolutionKey: { type: "hangoutsMeet" } },
      },
      reminders: { useDefault: true },
    }),
  });
  if (!res.ok) { const t = await res.text(); throw new Error(`Google event create failed: ${res.status} ${t.slice(0, 200)}`); }
  const ev = (await res.json()) as { id: string; hangoutLink?: string; conferenceData?: { entryPoints?: { uri: string }[] } };
  const meetLink = ev.hangoutLink ?? ev.conferenceData?.entryPoints?.find((e) => e.uri?.startsWith("https://meet.google.com/"))?.uri ?? "";
  return { eventId: ev.id, meetLink };
}

/** Retrieve the Meet link for an already-created event (conference generation is
 *  asynchronous on Google's side — the link may be empty immediately after create). */
export async function getEventMeetLink(eventId: string): Promise<string> {
  const token = await getAccessToken();
  const conn = await getConnection();
  const res = await fetch(`${CALENDAR_BASE}/calendars/${encodeURIComponent(conn?.calendarId || "primary")}/events/${eventId}?conferenceDataVersion=1`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`Google event get failed: ${res.status}`);
  const ev = (await res.json()) as { hangoutLink?: string; conferenceData?: { entryPoints?: { uri: string }[] } };
  return ev.hangoutLink ?? ev.conferenceData?.entryPoints?.find((e) => e.uri?.startsWith("https://meet.google.com/"))?.uri ?? "";
}

/** Bounded, exponential-backoff retrieval of the Meet link. Never returns an
 *  empty link — throws so callers keep the appointment unconfirmed. */
export async function getEventMeetLinkWithRetry(eventId: string, retries = 6): Promise<string> {
  for (let i = 0; i < retries; i++) {
    const link = await getEventMeetLink(eventId);
    if (link) return link;
    await new Promise((r) => setTimeout(r, 500 * 2 ** i));
  }
  throw new Error(`Google Meet link was not generated after ${retries} attempts (event ${eventId} retained for reconciliation)`);
}

/** Delete an event (cancellation). */
export async function deleteEvent(eventId: string): Promise<void> {
  const token = await getAccessToken();
  const conn = await getConnection();
  const res = await fetch(`${CALENDAR_BASE}/calendars/${encodeURIComponent(conn?.calendarId || "primary")}/events/${eventId}`, {
    method: "DELETE", headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok && res.status !== 410) throw new Error(`Google event delete failed: ${res.status}`);
}

const USERINFO_URL = "https://openidconnect.googleapis.com/v1/userinfo";

export interface GoogleIdentity {
  email: string;
  emailVerified: boolean;
  sub: string;
}

/** Verify the connected Google identity via the OIDC UserInfo endpoint.
 *  Requires only the openid/email/profile scopes already requested; it does
 *  NOT call the Calendar settings API (which would need broader permissions).
 *  Throws on HTTP errors (including expired/invalid tokens) so a failure can
 *  never be mistaken for a valid identity. */
export async function fetchCalendarProfile(accessTokenOverride?: string): Promise<GoogleIdentity> {
  const token = accessTokenOverride ?? await getAccessToken();
  const res = await fetch(USERINFO_URL, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) throw new Error("Google identity token is expired or invalid.");
    throw new Error(`Google identity lookup failed: HTTP ${res.status}`);
  }
  const j = (await res.json()) as { email?: string; email_verified?: boolean; sub?: string };
  if (!j.email || !j.email_verified || !j.sub) {
    throw new Error("Google identity is incomplete or email is not verified.");
  }
  return { email: j.email, emailVerified: j.email_verified, sub: j.sub };
}

/** Reject any connected account other than the expected onboarding account. */
export function assertExpectedAccount(actual: string, expected?: string): void {
  const exp = expected?.trim();
  if (!exp) return;
  if (actual.toLowerCase() !== exp.toLowerCase()) {
    throw new Error(`Connected account ${actual} does not match expected onboarding account ${exp}.`);
  }
}
