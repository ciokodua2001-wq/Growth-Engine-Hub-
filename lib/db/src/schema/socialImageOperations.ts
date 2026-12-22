import { pgTable, serial, text, integer, timestamp, uniqueIndex, index } from "drizzle-orm/pg-core";
import { projectsTable } from "./projects.js";

/** Idempotency ledger for social-image provider submissions (both trial and paid). */
export const socialImageOperationsTable = pgTable(
  "social_image_operations",
  {
    id: serial("id").primaryKey(),
    operationKey: text("operation_key").notNull(),
    userId: text("user_id").notNull(),
    projectId: integer("project_id").references(() => projectsTable.id, { onDelete: "cascade" }),
    contentHash: text("content_hash").notNull(),
    status: text("status").notNull().default("reserved"),
    resultUrl: text("result_url"),
    creditRecordedAt: timestamp("credit_recorded_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("social_image_operations_key_idx").on(table.operationKey),
    index("social_image_operations_user_idx").on(table.userId),
  ],
);
