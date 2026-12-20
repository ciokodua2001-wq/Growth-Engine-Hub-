import { pgTable, serial, text, timestamp, boolean } from "drizzle-orm/pg-core";
import { usersTable } from "./users";

/** Optional personal-onboarding requests from Growth/Agency customers. */
export const conciergeRequestsTable = pgTable("concierge_requests", {
  id: serial("id").primaryKey(),
  userId: text("user_id").notNull().references(() => usersTable.id),
  customerName: text("customer_name"),
  businessName: text("business_name"),
  timezone: text("timezone"),
  preferredAvailability: text("preferred_availability"),
  categories: text("categories"), // JSON string array
  comments: text("comments"),
  status: text("status").notNull().default("new"), // new | acknowledged | scheduled | in_progress | completed | cancelled
  adminNotes: text("admin_notes"),
  acknowledgedAt: timestamp("acknowledged_at", { withTimezone: true }),
  remindedAt: timestamp("reminded_at", { withTimezone: true }),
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
