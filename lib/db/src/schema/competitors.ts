import { pgTable, text, serial, timestamp, integer } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { projectsTable } from "./projects";

export const competitorsTable = pgTable("competitors", {
  id: serial("id").primaryKey(),
  projectId: integer("project_id").notNull().references(() => projectsTable.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  websiteUrl: text("website_url").notNull(),
  industry: text("industry"),
  description: text("description"),
  strengths: text("strengths"),
  weaknesses: text("weaknesses"),
  marketGaps: text("market_gaps"),
  pricingInsights: text("pricing_insights"),
  messagingInsights: text("messaging_insights"),
  hookStrength: integer("hook_strength"),
  conversionPotential: integer("conversion_potential"),
  differentiationScore: integer("differentiation_score"),
  /** Market the competitor actually serves (must overlap the target market). */
  market: text("market"),
  /** direct | indirect | regional | international_benchmark */
  competitorClass: text("competitor_class"),
  /** Why this company is relevant to THIS business and market. */
  relevanceExplanation: text("relevance_explanation"),
  /** URL of the supporting evidence (the competitor's own verified page). */
  evidenceUrl: text("evidence_url"),
  /** Short factual snippet retrieved from the evidence URL. */
  evidenceSummary: text("evidence_summary"),
  /** verified | unreachable | invalid_url | unverified */
  evidenceStatus: text("evidence_status"),
  /** high | medium | low — confidence in the competitive relevance claim. */
  confidence: text("confidence"),
  /** How the numeric scores were produced (AI qualitative estimate vs measured). */
  scoreBasis: text("score_basis"),
  /** Why the candidate was accepted or rejected as verified evidence. */
  verificationReason: text("verification_reason"),
  /** Candidate URL that a verified redirect/alternate domain replaced. */
  correctedFrom: text("corrected_from"),
  /** When the evidence was actually retrieved and verified. */
  verifiedAt: timestamp("verified_at", { withTimezone: true }),
  supersededAt: timestamp("superseded_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const insertCompetitorSchema = createInsertSchema(competitorsTable).omit({ id: true, createdAt: true });
export type InsertCompetitor = z.infer<typeof insertCompetitorSchema>;
export type Competitor = typeof competitorsTable.$inferSelect;

export const competitorReportTable = pgTable("competitor_report", {
  id: serial("id").primaryKey(),
  projectId: integer("project_id").notNull().references(() => projectsTable.id, { onDelete: "cascade" }).unique(),
  marketGaps: text("market_gaps"),
  positioningOpportunities: text("positioning_opportunities"),
  winningHooks: text("winning_hooks"),
  winningCtas: text("winning_ctas"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
});

export const insertCompetitorReportSchema = createInsertSchema(competitorReportTable).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertCompetitorReport = z.infer<typeof insertCompetitorReportSchema>;
export type CompetitorReport = typeof competitorReportTable.$inferSelect;
