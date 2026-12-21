import { pgTable, serial, text, timestamp, doublePrecision, integer, uniqueIndex } from "drizzle-orm/pg-core";

/**
 * Per-user, database-backed free-trial text expenditure ledger.
 *
 * A single row per trial user tracks cumulative spent amount plus the sum of
 * outstanding reservations. Reserving is done transactionally under a row lock
 * so concurrent requests cannot collectively exceed the hard ceiling.
 */
export const trialTextSpendTable = pgTable(
  "trial_text_spend",
  {
    id: serial("id").primaryKey(),
    userId: text("user_id").notNull(),
    trialStartedAt: timestamp("trial_started_at", { withTimezone: true }).notNull().defaultNow(),
    reservedUsd: doublePrecision("reserved_usd").notNull().default(0),
    spentUsd: doublePrecision("spent_usd").notNull().default(0),
    reservationCount: integer("reservation_count").notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex("trial_text_spend_user_idx").on(table.userId)],
);

export type TrialTextSpend = typeof trialTextSpendTable.$inferSelect;
