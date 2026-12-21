import { pgTable, serial, text, timestamp, boolean } from "drizzle-orm/pg-core";

/**
 * Administrator Google Calendar connection (onboarding delivery).
 *
 * Tokens are AES-256-GCM encrypted before storage; plaintext never enters the
 * DB or logs. This is independent of customer Google sign-in (Better Auth).
 */
export const googleCalendarConnectionsTable = pgTable("google_calendar_connections", {
  id: serial("id").primaryKey(),
  googleEmail: text("google_email").notNull(),
  calendarId: text("calendar_id"), // "primary" or a specific calendar
  accessTokenEnc: text("access_token_enc"), // encrypted
  refreshTokenEnc: text("refresh_token_enc"), // encrypted
  accessExpiresAt: timestamp("access_expires_at", { withTimezone: true }),
  status: text("status").notNull().default("disconnected"), // disconnected | connecting | connected | error
  lastSyncAt: timestamp("last_sync_at", { withTimezone: true }),
  lastError: text("last_error"),
  pendingState: text("pending_state"), // single-use OAuth state (hashed)
  pendingStateExpiresAt: timestamp("pending_state_expires_at", { withTimezone: true }),
  pendingStateActorId: text("pending_state_actor_id"), // initiating admin session
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type GoogleCalendarConnection = typeof googleCalendarConnectionsTable.$inferSelect;
export type NewGoogleCalendarConnection = typeof googleCalendarConnectionsTable.$inferInsert;
