import { pgTable, serial, text, integer, timestamp, jsonb, uniqueIndex, index } from "drizzle-orm/pg-core";
import { projectsTable } from "./projects.js";

export type CampaignReservationItem = { feature: string; amount: number };

/**
 * Transactional multi-channel campaign quota reservation ledger.
 *
 * A reservation atomically consumes all selected channels in one transaction,
 * then records an operation-keyed ledger row so retries are idempotent and
 * interrupted reservations can be reconciled (finalized or released) after a
 * crash. `status`: reserved -> finalized | released.
 */
export const campaignReservationsTable = pgTable(
  "campaign_reservations",
  {
    id: serial("id").primaryKey(),
    operationKey: text("operation_key").notNull(),
    userId: text("user_id").notNull(),
    projectId: integer("project_id").references(() => projectsTable.id, { onDelete: "cascade" }),
    periodStart: timestamp("period_start", { withTimezone: true }).notNull(),
    items: jsonb("items").notNull().$type<CampaignReservationItem[]>(),
    status: text("status").notNull().default("reserved"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    finalizedAt: timestamp("finalized_at", { withTimezone: true }),
    releasedAt: timestamp("released_at", { withTimezone: true }),
    contentHash: text("content_hash"),
    resultJson: jsonb("result_json"),
  },
  (table) => [
    uniqueIndex("campaign_reservations_operation_key_idx").on(table.operationKey),
    index("campaign_reservations_status_created_idx").on(table.status, table.createdAt),
    index("campaign_reservations_user_idx").on(table.userId),
  ],
);

export type CampaignReservation = typeof campaignReservationsTable.$inferSelect;
export type InsertCampaignReservation = typeof campaignReservationsTable.$inferInsert;
