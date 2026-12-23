import {
  pgTable,
  text,
  serial,
  timestamp,
  integer,
  numeric,
  bigint,
  jsonb,
  index,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { usersTable } from "./users";

/**
 * Durable ledger of mid-cycle subscription adjustments (upgrades).
 *
 * One row per logical subscription mutation (unique `operation_id`), capturing
 * the financial intent (previewed vs charged), the billing-period fraction and
 * the entitlement reconciliation that was applied. Supports durable recovery
 * after a crash/interruption and exactly-once entitlement application.
 */
export const subscriptionAdjustmentsTable = pgTable(
  "subscription_adjustments",
  {
    id: serial("id").primaryKey(),
    operationId: text("operation_id").notNull(),

    userId: text("user_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
    stripeCustomerId: text("stripe_customer_id"),
    stripeSubscriptionId: text("stripe_subscription_id").notNull(),
    stripeSubscriptionItemId: text("stripe_subscription_item_id"),

    fromPlan: text("from_plan").notNull(),
    toPlan: text("to_plan").notNull(),
    fromPriceId: text("from_price_id"),
    toPriceId: text("to_price_id").notNull(),

    billingPeriodStart: timestamp("billing_period_start", { withTimezone: true }),
    billingPeriodEnd: timestamp("billing_period_end", { withTimezone: true }),
    effectiveAt: timestamp("effective_at", { withTimezone: true }).notNull(),
    prorationTimestamp: bigint("proration_timestamp", { mode: "number" }),
    remainingFraction: numeric("remaining_fraction", { precision: 12, scale: 9 }),

    previousAllowances: jsonb("previous_allowances"),
    additionalAllowances: jsonb("additional_allowances"),
    adjustedAllowances: jsonb("adjusted_allowances"),
    consumedAtUpgrade: jsonb("consumed_at_upgrade"),
    purchasedAtUpgrade: jsonb("purchased_at_upgrade"),

    stripeInvoiceId: text("stripe_invoice_id"),
    stripePaymentIntentId: text("stripe_payment_intent_id"),
    amountPreviewed: integer("amount_previewed"),
    amountCharged: integer("amount_charged"),
    currency: text("currency"),

    // pending | applied | payment_required | failed | superseded
    status: text("status").notNull().default("pending"),
    // pending | reconciled | failed
    reconciliationStatus: text("reconciliation_status").notNull().default("pending"),
    failureReason: text("failure_reason"),

    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("subscription_adjustments_operation_id_key").on(t.operationId),
    index("subscription_adjustments_user_idx").on(t.userId),
    index("subscription_adjustments_sub_idx").on(t.stripeSubscriptionId),
  ],
);

/**
 * Effective in-period allowances per account + billing period.
 *
 * Written when a mid-cycle plan change prorates allowances, and cleared on
 * renewal so the full plan allowance applies again. Every quota resolver reads
 * this override so a prorated allowance is never overwritten by a later plan
 * sync or page refresh.
 */
export const subscriptionPeriodEntitlementsTable = pgTable(
  "subscription_period_entitlements",
  {
    userId: text("user_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
    periodStart: timestamp("period_start", { withTimezone: true }).notNull(),
    periodEnd: timestamp("period_end", { withTimezone: true }),
    plan: text("plan").notNull(),
    /** { feature: { limit: number | null, base: number | null, adjusted: number | null } } */
    allowances: jsonb("allowances").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("subscription_period_entitlements_pk").on(t.userId, t.periodStart),
  ],
);

export type SubscriptionAdjustment = typeof subscriptionAdjustmentsTable.$inferSelect;
export type SubscriptionPeriodEntitlement = typeof subscriptionPeriodEntitlementsTable.$inferSelect;
