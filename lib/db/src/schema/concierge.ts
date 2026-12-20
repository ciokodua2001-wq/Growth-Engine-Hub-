import { pgTable, serial, text, timestamp, boolean, integer, jsonb } from "drizzle-orm/pg-core";
import { usersTable } from "./users";

/**
 * Personal-onboarding appointments for Growth/Agency customers.
 *
 * Lifecycle statuses (explicit, validated transitions):
 *   requested → awaiting_confirmation → confirmed → (completed | cancelled | no_show)
 *   requested/confirmed → reschedule_requested → confirmed
 *   (any) → action_required
 */
export const conciergeRequestsTable = pgTable("concierge_requests", {
  id: serial("id").primaryKey(),
  userId: text("user_id").notNull().references(() => usersTable.id),
  reference: text("reference"), // GF-ONB-YYYY-XXXXXX (unique)
  plan: text("plan"), // subscription tier snapshot at booking ("growth" | "agency")
  durationMinutes: integer("duration_minutes").default(30),
  customerName: text("customer_name"),
  businessName: text("business_name"),
  email: text("email"),
  timezone: text("timezone"), // IANA identifier selected by customer
  projectId: integer("project_id"),
  website: text("website"),
  preferredAvailability: text("preferred_availability"),
  appointmentAt: timestamp("appointment_at", { withTimezone: true }), // UTC
  categories: text("categories"), // JSON string array of selected topics
  comments: text("comments"),
  status: text("status").notNull().default("requested"),
  // requested | awaiting_confirmation | confirmed | reschedule_requested |
  // completed | cancelled | no_show | action_required
  adminNotes: text("admin_notes"),
  meetLink: text("meet_link"), // Google Meet URL (never fabricated)
  eventId: text("event_id"), // Google Calendar event id
  acknowledgedAt: timestamp("acknowledged_at", { withTimezone: true }),
  confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
  completedAt: timestamp("completed_at", { withTimezone: true }),
  remindedAt: timestamp("reminded_at", { withTimezone: true }),
  cancelledReason: text("cancelled_reason"),
  rescheduledFromId: integer("rescheduled_from_id"),
  followUpSentAt: timestamp("follow_up_sent_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type ConciergeRequest = typeof conciergeRequestsTable.$inferSelect;
export type NewConciergeRequest = typeof conciergeRequestsTable.$inferInsert;

/** In-app administrator notifications (premium activation + onboarding requests). */
export const adminNotificationsTable = pgTable("admin_notifications", {
  id: serial("id").primaryKey(),
  type: text("type").notNull(), // "subscription_activated" | "onboarding_request"
  title: text("title").notNull(),
  body: text("body"),
  link: text("link"),
  isRead: boolean("is_read").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type AdminNotification = typeof adminNotificationsTable.$inferSelect;
export type NewAdminNotification = typeof adminNotificationsTable.$inferInsert;

/**
 * Server-side customer onboarding preferences, persisted across devices/browsers
 * so "Remind Me Later" and "Set Up Myself" survive sign-out/sign-in.
 */
export const onboardingPreferencesTable = pgTable("onboarding_preferences", {
  userId: text("user_id").primaryKey().references(() => usersTable.id),
  dismissed: text("dismissed").notNull().default("none"), // none | remind_later | self_setup
  remindAfter: timestamp("remind_after", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type OnboardingPreference = typeof onboardingPreferencesTable.$inferSelect;

/** Owner availability/workload protection defaults (editable in admin). */
export const onboardingAvailabilityTable = pgTable("onboarding_availability", {
  id: integer("id").primaryKey().default(1), // singleton row (id=1)
  adminTimezone: text("admin_timezone").notNull().default("America/Edmonton"),
  weekdays: text("weekdays").notNull().default("2,3,4"), // 0=Sun ... 6=Sat (Tue/Wed/Thu)
  startTime: text("start_time").notNull().default("10:00"),
  endTime: text("end_time").notNull().default("14:00"),
  bufferMinutes: integer("buffer_minutes").notNull().default(15),
  minNoticeHours: integer("min_notice_hours").notNull().default(24),
  maxAdvanceDays: integer("max_advance_days").notNull().default(14),
  maxPerDay: integer("max_per_day").notNull().default(3),
  maxPerWeek: integer("max_per_week").notNull().default(9),
  paused: boolean("paused").notNull().default(false),
  vacationMode: boolean("vacation_mode").notNull().default(false),
  pausedMessage: text("paused_message"),
  blockedDates: text("blocked_dates"), // JSON array "YYYY-MM-DD"
  autoConfirm: boolean("auto_confirm").notNull().default(false),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type OnboardingAvailability = typeof onboardingAvailabilityTable.$inferSelect;

/** Immutable audit trail for entitlement overrides + manual grants. */
export const onboardingAuditLogTable = pgTable("onboarding_audit_log", {
  id: serial("id").primaryKey(),
  actorId: text("actor_id").notNull(), // admin user id
  userId: text("user_id").notNull(), // affected customer
  action: text("action").notNull(), // grant_session | revoke_session | mark_completed | restore_session
  reason: text("reason"),
  metadata: jsonb("metadata"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type OnboardingAuditLog = typeof onboardingAuditLogTable.$inferSelect;
