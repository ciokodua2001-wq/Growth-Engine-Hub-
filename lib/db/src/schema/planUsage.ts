import { pgTable, text, serial, timestamp, integer, uniqueIndex, index } from "drizzle-orm/pg-core";
import { projectsTable } from "./projects";

/**
 * Monthly usage tracking for paid plans - scoped to the SUBSCRIPTION HOLDER
 * (userId = project owner), NOT the project, so a customer with multiple
 * projects or team members cannot multiply their monthly allowances.
 *
 * One row per (userId, feature, periodStart) where periodStart is the first day
 * of the UTC calendar month. Rows are upserted atomically inside a transaction
 * (SELECT ... FOR UPDATE) to prevent double-spending.
 *
 * `projectId` is retained for historical/audit back-reference on legacy rows;
 * new consumption is keyed and enforced on `userId`.
 */
export const planUsageTable = pgTable(
  "plan_usage",
  {
    id: serial("id").primaryKey(),
    projectId: integer("project_id").references(() => projectsTable.id, { onDelete: "cascade" }),
    userId: text("user_id"),
    feature: text("feature").notNull(),
    count: integer("count").notNull().default(0),
    periodStart: timestamp("period_start", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    // Legacy per-project index (kept for historical rows / audit).
    uniqueIndex("plan_usage_project_feature_period_idx").on(
      table.projectId,
      table.feature,
      table.periodStart,
    ),
    // Workspace-scoped enforcement key. NULL userId (legacy rows) are distinct,
    // so historical rows never collide with new workspace-scoped rows.
    uniqueIndex("plan_usage_user_feature_period_idx").on(
      table.userId,
      table.feature,
      table.periodStart,
    ),
    index("plan_usage_user_idx").on(table.userId),
  ],
);

export type PlanUsage = typeof planUsageTable.$inferSelect;
export type InsertPlanUsage = typeof planUsageTable.$inferInsert;
