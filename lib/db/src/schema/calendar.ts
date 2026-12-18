import { pgTable, text, serial, timestamp, integer } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { projectsTable } from "./projects";

// Content Calendar planning activities. These are the client's own planned
// marketing tasks (manual or AI-planned) and are distinct from the actual
// scheduled social/email records, which live in social_posts / email_campaigns.
// `status` is one of: planned, draft, ready, scheduled, published, failed.
// `published` is only ever set by an explicit, confirmed publication action.
export const calendarActivitiesTable = pgTable("calendar_activities", {
  id: serial("id").primaryKey(),
  projectId: integer("project_id").notNull().references(() => projectsTable.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  description: text("description"),
  type: text("type").notNull().default("other"), // social | email | video | image | campaign | other
  status: text("status").notNull().default("planned"),
  scheduledAt: timestamp("scheduled_at", { withTimezone: true }),
  campaignId: integer("campaign_id"),
  assetId: integer("asset_id"),
  sourceModule: text("source_module"),
  sourceId: integer("source_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const insertCalendarActivitySchema = createInsertSchema(calendarActivitiesTable).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertCalendarActivity = z.infer<typeof insertCalendarActivitySchema>;
export type CalendarActivity = typeof calendarActivitiesTable.$inferSelect;
