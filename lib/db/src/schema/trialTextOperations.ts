import { pgTable, serial, text, timestamp, doublePrecision, integer, jsonb, uniqueIndex, index } from "drizzle-orm/pg-core";

/** Per-operation trial spend ledger. Idempotent reservations keyed by operationKey. */
export const trialTextOperationsTable = pgTable(
  "trial_text_operations",
  {
    id: serial("id").primaryKey(),
    operationKey: text("operation_key").notNull(),
    userId: text("user_id").notNull(),
    projectId: integer("project_id"),
    contentHash: text("content_hash").notNull().default(""),
    reservedUsd: doublePrecision("reserved_usd").notNull().default(0),
    actualUsd: doublePrecision("actual_usd").notNull().default(0),
    status: text("status").notNull().default("reserved"),
    resultJson: jsonb("result_json"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("trial_text_operations_key_idx").on(table.operationKey),
    index("trial_text_operations_user_idx").on(table.userId),
  ],
);
