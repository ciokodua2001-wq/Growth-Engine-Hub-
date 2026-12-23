import { pgTable, text, timestamp } from "drizzle-orm/pg-core";

/**
 * Short-lived, database-backed mutex that serialises subscription
 * checkout/plan-change operations per billing account (user id = primary key).
 *
 * Prevents concurrent Checkout requests and repeated clicks from creating
 * duplicate Stripe subscriptions. Acquired with an atomic
 * INSERT ... ON CONFLICT DO UPDATE ... WHERE expires_at < now() RETURNING so
 * exactly one caller wins; stale locks self-expire.
 */
export const subscriptionCheckoutLocksTable = pgTable("subscription_checkout_locks", {
  userId:    text("user_id").primaryKey(),
  token:     text("token").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type SubscriptionCheckoutLock = typeof subscriptionCheckoutLocksTable.$inferSelect;

/**
 * Tracks the single in-flight subscription Checkout session per user so a
 * repeated click or a retried request reuses the SAME session instead of
 * creating a second one (which could later complete into a duplicate
 * subscription). Cleared on completion and self-expires.
 */
export const subscriptionPendingCheckoutsTable = pgTable("subscription_pending_checkouts", {
  userId:    text("user_id").primaryKey(),
  sessionId: text("session_id").notNull(),
  priceId:   text("price_id").notNull(),
  plan:      text("plan").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type SubscriptionPendingCheckout = typeof subscriptionPendingCheckoutsTable.$inferSelect;
