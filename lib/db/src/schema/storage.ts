import { pgTable, text, serial, timestamp, bigint } from "drizzle-orm/pg-core";

/**
 * Cached workspace storage accounting per subscription holder (user).
 * `usedBytes` is the SUM of completed customer asset sizes across all projects
 * owned by the user. Recomputed by storageAccounting.recomputeStorageUsage().
 * Storage does NOT reset monthly.
 */
export const storageUsageTable = pgTable("storage_usage", {
  userId: text("user_id").primaryKey(),
  usedBytes: bigint("used_bytes", { mode: "number" }).notNull().default(0),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Threshold notifications raised at 75% / 90% / 100% storage utilization.
 * Read-only audit trail - no deletion is performed here.
 */
export const storageAlertsTable = pgTable("storage_alerts", {
  id: serial("id").primaryKey(),
  userId: text("user_id").notNull(),
  level: text("level").notNull(), // "75" | "90" | "100"
  usedBytes: bigint("used_bytes", { mode: "number" }).notNull(),
  limitBytes: bigint("limit_bytes", { mode: "number" }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
