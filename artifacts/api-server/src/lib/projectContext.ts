import { eq, desc, and, isNull } from "drizzle-orm";
import { db } from "@workspace/db";
import {
  projectsTable,
  businessAnalysisTable,
  personasTable,
  marketingStrategyTable,
  competitorsTable,
} from "@workspace/db";
import { renderIntelligenceContext } from "./businessIntelligence.js";
import { isVerifiedEvidence } from "./competitorVerifier.js";

export interface GroundingContext {
  project: typeof projectsTable.$inferSelect;
  analysis: typeof businessAnalysisTable.$inferSelect;
  personas: (typeof personasTable.$inferSelect)[];
  strategy: (typeof marketingStrategyTable.$inferSelect) | null;
  competitors: (typeof competitorsTable.$inferSelect)[];
}

/**
 * Fetches everything needed to ground an AI generation call in a project's real
 * business context. Returns null if the project doesn't exist or its business
 * analysis hasn't completed yet — callers should surface a 409 telling the user
 * to run analysis first, since generating content without this context would
 * fall back to generic, non-business-specific output.
 */
export interface ProjectIdentity {
  name: string;
  websiteUrl: string | null;
  sourceType?: string | null;
  sourceUrl?: string | null;
}

/**
 * Human-readable identity for a project, used anywhere we previously
 * interpolated `project.websiteUrl` into AI prompts, emails, or UI. For
 * website-less projects this returns the primary social/manual source
 * instead of the literal string "null" or a fake placeholder URL.
 */
export function projectIdentityLabel(p: ProjectIdentity): string {
  if (p.websiteUrl) return p.websiteUrl;
  if (p.sourceUrl) return `${p.sourceType ?? "source"}: ${p.sourceUrl}`;
  return p.name || "this business";
}

export async function getGroundingContext(projectId: number): Promise<GroundingContext | null> {
  const [project] = await db.select().from(projectsTable).where(eq(projectsTable.id, projectId));
  const [analysis] = await db
    .select()
    .from(businessAnalysisTable)
    .where(eq(businessAnalysisTable.projectId, projectId))
    .orderBy(desc(businessAnalysisTable.createdAt));

  if (!project || !analysis || analysis.status !== "complete") {
    return null;
  }

  // Superseded rows are historical work and must never silently contaminate
  // a new generation as if they were current intelligence.
  const [personas, [strategy], competitors] = await Promise.all([
    db
      .select()
      .from(personasTable)
      .where(and(eq(personasTable.projectId, projectId), isNull(personasTable.supersededAt))),
    db
      .select()
      .from(marketingStrategyTable)
      .where(eq(marketingStrategyTable.projectId, projectId))
      .orderBy(desc(marketingStrategyTable.createdAt)),
    db
      .select()
      .from(competitorsTable)
      .where(and(eq(competitorsTable.projectId, projectId), isNull(competitorsTable.supersededAt))),
  ]);

  // Only evidence-backed competitors may ground downstream generation: a
  // candidate whose site could not be verified must never shape strategy,
  // reports or content.
  const verifiedCompetitors = competitors.filter((c) => isVerifiedEvidence(c.evidenceStatus));

  return { project, analysis, personas, strategy: strategy ?? null, competitors: verifiedCompetitors };
}

/** Renders the grounding context into a compact text block for use in AI prompts. */
export function renderGroundingBlock(ctx: GroundingContext): string {
  const { project, analysis, personas, strategy, competitors } = ctx;
  return `${renderIntelligenceContext(project, analysis)}
Customer pain points: ${analysis.customerPainPoints}
Brand voice: ${analysis.brandVoice}
Customer benefits: ${analysis.customerBenefits}
Purchase triggers: ${analysis.purchaseTriggers}
${strategy ? `\nPositioning statement: ${strategy.positioningStatement}\nMessaging framework: ${strategy.messagingFramework}\nBrand voice guide: ${strategy.brandVoiceGuide}\nCampaign strategy: ${strategy.campaignStrategy}` : ""}
${personas.length > 0 ? `\nBuyer personas:\n${personas.map(p => `- ${p.name} (${p.occupation}): motivations="${p.motivations}", objections="${p.objections}"`).join("\n")}` : ""}
${competitors.length > 0 ? `\nVerified competitors (website evidence confirmed; never assert claims about any competitor not listed here): ${competitors.map(c => `${c.name} [${c.competitorClass ?? "unclassified"}] (evidence: ${c.evidenceUrl ?? "n/a"})`).join(", ")}` : "\nNo competitor has verified website evidence - do not assert competitive claims about named competitors."}

Use the authoritative business context above for every generation. Do not invent a different target market, product set, customer segment or positioning. Respect any explicit task-specific instructions from the user; if they conflict with the confirmed context, follow the user's instruction but do not silently rewrite the business's identity.`;
}
