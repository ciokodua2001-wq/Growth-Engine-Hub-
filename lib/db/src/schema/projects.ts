import { pgTable, text, serial, timestamp, boolean, integer } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { usersTable } from "./users";

export const projectsTable = pgTable("projects", {
  id: serial("id").primaryKey(),
  ownerId: text("owner_id").references(() => usersTable.id, { onDelete: "set null" }),
  name: text("name").notNull(),
  websiteUrl: text("website_url"),
  description: text("description"),
  status: text("status").notNull().default("pending"),
  industry: text("industry"),
  logoUrl: text("logo_url"),
  autonomousMode: boolean("autonomous_mode").notNull().default(false),
  brandingCompanyName: text("branding_company_name"),
  brandingAccentColor: text("branding_accent_color"),
  brandingSecondaryColor: text("branding_secondary_color"),
  brandingWebsite: text("branding_website"),
  brandingContactEmail: text("branding_contact_email"),
  brandingPhone: text("branding_phone"),
  brandingFooter: text("branding_footer"),
  plan: text("plan").notNull().default("starter"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
  /**
   * BCP-47 locale code auto-detected during onboarding from the project's
   * website URL (e.g. "es-MX", "de-DE", "pt-BR"). Null means detection
   * produced no result and the system should default to English.
   */
  detectedLocale: text("detected_locale"),
  /**
   * Persistent customer-selected output language (BCP-47: es-MX, de-DE, fr-FR,
   * pt-BR; null/empty = English default). Distinct from detectedLocale, which
   * describes the market inferred from the website. Applies to all AI-generated
   * content for this project unless an explicit per-request override is given.
   */
  outputLanguage: text("output_language"),
  /**
   * Primary source type for this project: "website" | "instagram" | "facebook" |
   * "tiktok" | "whatsapp" | "youtube" | "linkedin" | "manual".
   * Independent of operatingModel. When "website", sourceUrl stays null and
   * websiteUrl remains authoritative (no duplication).
   */
  sourceType: text("source_type").notNull().default("website"),
  /**
   * Primary source URL/handle for non-website sources (null for website).
   */
  sourceUrl: text("source_url"),
  /**
   * Operating model: "business" | "creator" | "hybrid". Defaults to "business"
   * for backward compatibility with existing projects.
   */
  operatingModel: text("operating_model").notNull().default("business"),
});

export const insertProjectSchema = createInsertSchema(projectsTable).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertProject = z.infer<typeof insertProjectSchema>;
export type Project = typeof projectsTable.$inferSelect;

export const activityTable = pgTable("activity", {
  id: serial("id").primaryKey(),
  projectId: integer("project_id").notNull().references(() => projectsTable.id, { onDelete: "cascade" }),
  type: text("type").notNull(),
  description: text("description").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type Activity = typeof activityTable.$inferSelect;
