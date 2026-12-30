import { Router, type IRouter } from "express";
import { eq, desc, and, isNull, isNotNull } from "drizzle-orm";
import { db } from "@workspace/db";
import {
  businessAnalysisTable,
  personasTable,
  marketingStrategyTable,
  competitorsTable,
  projectsTable,
  activityTable,
  businessSourcesTable,
  analysisSourcesTable,
} from "@workspace/db";
import {
  AnalyzeWebsiteParams,
  AnalyzeWebsiteBody,
  GetBusinessAnalysisParams,
  ListPersonasParams,
  GeneratePersonasParams,
  GetMarketingStrategyParams,
  GenerateMarketingStrategyParams,
} from "@workspace/api-zod";
import { generateJson } from "../lib/aiJson.js";
import { sendCustomerFacingAiError } from "../lib/aiCustomerError.js";
import { consumeQuota, createQuotaRefund, getQuotaRemaining, releaseQuota, resolveSubscription } from "../lib/planLimits.js";
import { requireProjectOwnershipParam, requireActiveSubscription } from "../lib/authz.js";
import { resolveReportBranding } from "../lib/reportBranding.js";
import {
  buildPdfBuffer,
  pdfHeader,
  pdfSection,
  pdfSubBlock,
  pdfBody,
  pdfParseSubsections,
  pdfResourceLinks,
  stampFooters,
} from "../lib/reportPdf.js";
import { getAccountBranding } from "../lib/accountBranding.js";
import { recordGenerated, recordGeneratedBatch, hashContent } from "../lib/contentIntegrity.js";
import { notifyAnalysisComplete } from "../lib/emailNotifier.js";
import { projectIdentityLabel } from "../lib/projectContext.js";
import {
  ingestSource,
  buildGroundingText,
  isSufficientGrounding,
  dedupeSources,
  retrievedSourceFromDeclared,
  capGroundingText,
  type SourceType,
  type RetrievedSource,
} from "../lib/businessSourceIngestor.js";
import { retrieveMetaSourcesForProject } from "../lib/metaProfileRetrieval.js";
import { detectCrossBusinessMismatch } from "../lib/sourceIdentityGuard.js";
import { MARKET_CONTEXT_SEMANTICS, UNTRUSTED_CONTENT_NOTICE } from "../lib/businessIntelligence.js";

const router: IRouter = Router();

router.param("id", requireProjectOwnershipParam());

interface BusinessAnalysisResult {
  industry: string;
  businessSummary: string;
  products: string;
  services: string;
  uniqueValueProposition: string;
  targetCustomers: string;
  idealCustomerProfile: string;
  customerPainPoints: string;
  brandVoice: string;
  brandPositioning: string;
  customerBenefits: string;
  purchaseTriggers: string;
  marketOpportunities: string;
  growthOpportunities: string;
  targetMarkets: string;
  operatingLocations: string;
  languages: string;
  currencies: string;
  contextAssumptions: string;
  contextConfidence: string;
  sourceLimitations?: string | null;
}

type OperatingModel = "business" | "creator" | "hybrid";

const FIELD_SEMANTICS: Record<OperatingModel, string> = {
  business: `{
  "industry": "the single most accurate industry/category for this specific business",
  "businessSummary": "what this business actually does, in plain terms",
  "products": "the specific products this business sells, based on the content",
  "services": "the specific services this business offers, based on the content",
  "uniqueValueProposition": "what makes this business different from alternatives, based on the content",
  "targetCustomers": "who this business's content and offering is clearly aimed at",
  "idealCustomerProfile": "a specific description of the ideal customer (role/context/budget if inferable)",
  "customerPainPoints": "the pain points this business's messaging suggests it solves",
  "brandVoice": "how this business communicates (tone, style) based on the actual copy",
  "brandPositioning": "how this business positions itself in its market based on the content",
  "customerBenefits": "the concrete benefits this business promises customers",
  "purchaseTriggers": "what would realistically prompt this business's target customer to buy",
  "marketOpportunities": "specific, plausible marketing opportunities for this business",
  "growthOpportunities": "specific, plausible growth opportunities for this business"
}`,
  creator: `{
  "industry": "the creator's content niche (e.g. comedy, fashion, beauty, tech, education, lifestyle, music)",
  "businessSummary": "an overview of the creator and their channel/audience",
  "products": "digital products, merchandise, or offerings if mentioned, otherwise 'not-applicable'",
  "services": "sponsorships, brand collaborations, consulting, or services if mentioned, otherwise 'not-applicable'",
  "uniqueValueProposition": "the creator's unique value proposition (what makes their content distinctive)",
  "targetCustomers": "the creator's target audience",
  "idealCustomerProfile": "the ideal audience member or ideal brand-partner profile",
  "customerPainPoints": "the audience problems, interests, or unmet needs the creator addresses",
  "brandVoice": "the creator's personality and communication style",
  "brandPositioning": "how the creator differentiates from others in their niche",
  "customerBenefits": "the value the audience gets from the creator's content",
  "purchaseTriggers": "what motivates the audience to follow, engage, subscribe, or convert",
  "marketOpportunities": "audience and niche opportunities",
  "growthOpportunities": "creator growth and monetization opportunities"
}`,
  hybrid: `{
  "industry": "the primary niche/category spanning both the creator's content and their commercial offering",
  "businessSummary": "an overview of this creator-business (audience + products/services)",
  "products": "the specific products or digital goods they sell, or 'not-applicable'",
  "services": "services, sponsorships, or collaborations, or 'not-applicable'",
  "uniqueValueProposition": "what makes this creator-business distinctive",
  "targetCustomers": "the target audience and/or customers",
  "idealCustomerProfile": "the ideal audience member and/or buyer",
  "customerPainPoints": "audience problems and customer pain points addressed",
  "brandVoice": "the creator-business's personality and tone",
  "brandPositioning": "how it differentiates in its niche/market",
  "customerBenefits": "the value delivered to audience and customers",
  "purchaseTriggers": "what motivates the audience to engage, subscribe, or buy",
  "marketOpportunities": "audience, niche, and commercial opportunities",
  "growthOpportunities": "growth and monetization opportunities"
}`,
};

function fullFieldSemantics(model: OperatingModel): string {
  // The geography/context fields are mandatory in every operating model: without
  // them downstream modules had no market anchor and defaulted to global priors.
  return FIELD_SEMANTICS[model].replace(/\}\s*$/, `,\n  ${MARKET_CONTEXT_SEMANTICS}\n}`);
}

async function analyzeBusinessWithAi(params: {
  identity: string;
  title: string | null;
  metaDescription: string | null;
  text: string;
  extraPrompt?: string;
  operatingModel: OperatingModel;
  projectId: number;
  locale?: string;
  sourceLimitations?: string | null;
}): Promise<BusinessAnalysisResult> {
  const model = params.operatingModel;
  const kind = model === "creator" ? "content creator" : model === "hybrid" ? "creator-business" : "business";
  return generateJson<BusinessAnalysisResult>({
    label: "website-analysis",
    projectId: params.projectId,
    locale: params.locale,
    system:
      "You are a senior marketing strategist and analyst. You produce precise, specific, non-generic intelligence " +
      "grounded strictly in the provided content. Never invent products, services, sponsorships, revenue, or " +
      "audience statistics that are not stated or strongly implied. If a field genuinely does not apply, return " +
      "the exact string \"not-applicable\"; if it is unknowable from the content, return \"unknown\". " +
      "Respond with ONLY a single JSON object, no prose, no markdown fences.",
    prompt: `Analyze this ${kind} based on the actual content provided.

Identity: ${params.identity}
Page title: ${params.title ?? "(none)"}
Meta description: ${params.metaDescription ?? "(none)"}

${UNTRUSTED_CONTENT_NOTICE}

Content (from the live source or the owner's manual description):
"""
${params.text}
"""
${params.extraPrompt ? `\nAdditional context from the owner: ${params.extraPrompt}\n` : ""}
${params.sourceLimitations ? `Source limitations (be transparent about these): ${params.sourceLimitations}\n` : ""}
Geography rules: extract targetMarkets, operatingLocations, languages and currencies ONLY from explicit statements or clear offer signals in the content above. NEVER infer the target market from a domain extension, URL subdomain, IP/server location or billing currency. Where the content does not establish a fact, return "unknown" for that field and record what is unresolved in contextAssumptions. Do not fabricate.

Return a JSON object with exactly these string fields, each 1-3 sentences, specific to THIS ${kind} (do not use generic boilerplate):
${fullFieldSemantics(model)}`,
  });
}

// Analyze website and generate business intelligence
router.post("/projects/:id/analyze", requireActiveSubscription, async (req, res): Promise<void> => {
  const params = AnalyzeWebsiteParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const parsed = AnalyzeWebsiteBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const projectId = params.data.id;
  const project = req.project!;

  // Resolve the primary source from the request body, falling back to the
  // project's persisted source fields.
  const sourceType = (parsed.data.sourceType ?? project.sourceType ?? "website") as SourceType;
  const websiteUrl = parsed.data.websiteUrl ?? project.websiteUrl ?? null;
  const sourceUrl = parsed.data.sourceUrl ?? project.sourceUrl ?? null;
  let declaredContent = parsed.data.businessDescription?.trim() || null;

  // For social/manual projects (no website), fall back to the declared content
  // the owner supplied during onboarding so a creator or business without a
  // website can be analyzed without re-typing their description. The onboarding
  // flow persists this on business_sources.declared_content (and projects.description
  // carries goal + market + description), but the analyze request body only ever
  // receives it when the caller passes `businessDescription` - so resolve it here.
  if (!declaredContent && sourceType !== "website") {
    const [persistedSource] = await db
      .select({ declaredContent: businessSourcesTable.declaredContent })
      .from(businessSourcesTable)
      .where(
        and(
          eq(businessSourcesTable.projectId, projectId),
          eq(businessSourcesTable.sourceType, sourceType),
        ),
      )
      .orderBy(desc(businessSourcesTable.createdAt))
      .limit(1);
    declaredContent = persistedSource?.declaredContent ?? project.description ?? null;
  }

  if (sourceType === "website" && !websiteUrl) {
    res.status(400).json({ error: "A website URL is required for website analysis. Switch the project source to a social/manual source, or provide a business description." });
    return;
  }
  if (sourceType !== "website" && !sourceUrl && !declaredContent) {
    res.status(400).json({ error: "Add a profile URL/handle or describe your business so GrowthForge has something to analyze." });
    return;
  }

  // ── Multi-source grounding ────────────────────────────────────────────
  // Gather every usable source: the primary source (request body), authorized
  // Meta-retrieved profiles, and any other declared social/manual sources in
  // the ledger. A failed provider never blocks an otherwise valid analysis.
  const primary = await ingestSource({ sourceType, websiteUrl, sourceUrl, declaredContent });

  let metaSources: RetrievedSource[] = [];
  try {
    metaSources = await retrieveMetaSourcesForProject(projectId);
  } catch (err) {
    req.log.warn({ err, projectId }, "Meta profile retrieval failed; continuing without it");
  }

  const primaryValue = primary.sourceUrl ?? primary.sourceType;
  const ledger = await db
    .select()
    .from(businessSourcesTable)
    .where(and(eq(businessSourcesTable.projectId, projectId), eq(businessSourcesTable.status, "active")));

  const extraSources = ledger
    .filter((row) => {
      const rowValue = row.sourceValue ?? row.sourceType;
      const isPrimary = row.sourceType === primary.sourceType && rowValue === primaryValue;
      const isMeta = metaSources.some(
        (m) => m.sourceType === row.sourceType && (m.sourceUrl ?? m.sourceType) === rowValue,
      );
      return !isPrimary && !isMeta;
    })
    .map((row) => retrievedSourceFromDeclared(row.sourceType as SourceType, row.sourceUrl, row.declaredContent))
    .filter((s) => s.text && s.text.trim().length > 0);

  const allSources = dedupeSources([primary, ...metaSources, ...extraSources]);

  // Cross-business source safeguard: detect likely mixing and require explicit
  // confirmation before combining sources that appear to be different businesses.
  const mismatch = detectCrossBusinessMismatch(allSources, {
    projectName: project.name,
    websiteUrl: project.websiteUrl,
    sourceType: project.sourceType,
  });
  const confirmSources = parsed.data.confirmSources === true;
  if (mismatch.requiresConfirmation && !confirmSources) {
    res.status(409).json({
      error: "Sources may belong to different businesses. Review and confirm before continuing.",
      sourceMismatch: mismatch,
    });
    return;
  }

  const grounding = buildGroundingText(allSources);
  grounding.text = capGroundingText(grounding.text);
  if (!isSufficientGrounding(grounding.text)) {
    res.status(400).json({
      error:
        "Not enough information to analyze. Provide a website, connect an authorized social profile, or add a longer business description.",
      ...(primary.retrievalError ? { sourceError: primary.retrievalError } : {}),
    });
    return;
  }

  // Disclose retrieval limitations instead of silently analysing thin content
  // (a JS-rendered site previously produced a 320-char context with no market).
  const sourceLimitations: string[] = [];
  if (primary.retrievalError) {
    sourceLimitations.push(`Primary source could not be retrieved (${primary.retrievalError}).`);
  }
  if (primary.thinContent) {
    sourceLimitations.push(
      `The website returned very little readable text (${primary.text.trim().length} characters) - it may be JavaScript-rendered, so the target market and offer details could not be fully verified.`,
    );
  }
  if (grounding.text.includes("[content truncated at limit]")) {
    sourceLimitations.push("Source content was truncated at the analysis limit.");
  }
  const sourceLimitationsText = sourceLimitations.length ? sourceLimitations.join(" ") : null;

  // Customer-confirmed context is authoritative and must survive a regeneration.
  const [priorConfirmed] = await db
    .select()
    .from(businessAnalysisTable)
    .where(and(eq(businessAnalysisTable.projectId, projectId), isNotNull(businessAnalysisTable.contextConfirmedAt)))
    .orderBy(desc(businessAnalysisTable.createdAt))
    .limit(1);

  const quota = await consumeQuota(projectId, "analysis");
  if (!quota.allowed) {
    res.status(403).json({ error: quota.message });
    return;
  }
  // A failed analysis must not burn the customer's monthly website-analysis
  // allowance. The refund handle is idempotent, so only one release can occur.
  const refundAnalysisQuota = createQuotaRefund(projectId, "analysis");

  const operatingModel = (project.operatingModel ?? "business") as OperatingModel;

  let result: BusinessAnalysisResult;
  try {
    result = await analyzeBusinessWithAi({
      identity: projectIdentityLabel(project),
      title: grounding.title,
      metaDescription: grounding.metaDescription,
      text: grounding.text,
      extraPrompt: parsed.data.prompt,
      operatingModel,
      projectId,
      locale: typeof (req.body as { targetLocale?: unknown })?.targetLocale === "string" ? (req.body as { targetLocale: string }).targetLocale : undefined,
      sourceLimitations: sourceLimitationsText,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "unknown error";
    req.log.error({ err, projectId }, "Analysis failed");
    await refundAnalysisQuota().catch((relErr) => req.log.error({ err: relErr }, "Failed to refund analysis quota"));

    // Append-only: never overwrite prior successful history. Record a "failed"
    // marker only when no analysis row exists yet.
    const [anyAnalysis] = await db
      .select({ id: businessAnalysisTable.id })
      .from(businessAnalysisTable)
      .where(eq(businessAnalysisTable.projectId, projectId))
      .limit(1);
    if (!anyAnalysis) {
      await db.insert(businessAnalysisTable).values({ projectId, status: "failed" });
    }

    await db.insert(activityTable).values({
      projectId,
      type: "analysis",
      description: `Analysis failed: ${message}`,
    });

    res.status(422).json({ error: message });
    return;
  }

  // Preserve customer-confirmed market context (never silently overwritten by
  // a later model assumption); the confirmation is carried onto the new version.
  let confirmedCarried = false;
  if (priorConfirmed) {
    const carry = <K extends "targetMarkets" | "operatingLocations" | "languages" | "currencies">(key: K) => {
      const v = priorConfirmed[key];
      if (v && v.trim() && v.trim().toLowerCase() !== "unknown") {
        result[key] = v;
        confirmedCarried = true;
      }
    };
    carry("targetMarkets");
    carry("operatingLocations");
    carry("languages");
    carry("currencies");
  }
  result.sourceLimitations = sourceLimitationsText ?? null;
  if (confirmedCarried) {
    result.contextAssumptions =
      [result.contextAssumptions && result.contextAssumptions !== "none" ? result.contextAssumptions : null,
       "Customer-confirmed market context from the previous version was preserved."]
        .filter(Boolean).join(" ");
  }

  // Append-only: every successful analysis creates a NEW version.
  const [analysis] = await db
    .insert(businessAnalysisTable)
    .values({
      projectId,
      status: "complete",
      ...result,
      contextConfirmedAt: confirmedCarried ? priorConfirmed!.contextConfirmedAt : null,
    })
    .returning();

  // Persist every grounding source into the ledger and link an immutable
  // analysis-source snapshot per source, so provenance stays per-source.
  const groundSources = allSources.filter((s) => s.text && s.text.trim().length > 0);
  for (const retrieved of groundSources) {
    const sourceValue = retrieved.sourceUrl ?? retrieved.sourceType;
    const [existingSource] = await db
      .select()
      .from(businessSourcesTable)
      .where(
        and(
          eq(businessSourcesTable.projectId, projectId),
          eq(businessSourcesTable.sourceType, retrieved.sourceType),
          eq(businessSourcesTable.sourceValue, sourceValue),
        ),
      )
      .limit(1);

    let sourceId: number;
    if (existingSource) {
      sourceId = existingSource.id;
      await db
        .update(businessSourcesTable)
        .set({
          sourceUrl: retrieved.sourceUrl,
          declaredContent: retrieved.declaredContent,
          retrievedContent: retrieved.retrievedContent,
          retrievalMethod: retrieved.retrievalMethod,
          retrievedAt: retrieved.retrievedAt,
          contentHash: hashContent(retrieved.text),
          status: "active",
        })
        .where(eq(businessSourcesTable.id, sourceId));
    } else {
      const [inserted] = await db
        .insert(businessSourcesTable)
        .values({
          projectId,
          sourceType: retrieved.sourceType,
          sourceUrl: retrieved.sourceUrl,
          sourceValue,
          displayLabel: retrieved.sourceUrl ?? retrieved.sourceType,
          authorizationStatus: retrieved.retrievalMethod === "meta_graph_api" ? "authorized" : "none",
          retrievalMethod: retrieved.retrievalMethod,
          retrievedAt: retrieved.retrievedAt,
          contentHash: hashContent(retrieved.text),
          declaredContent: retrieved.declaredContent,
          retrievedContent: retrieved.retrievedContent,
          status: "active",
        })
        .returning();
      sourceId = inserted.id;
    }

    await db.insert(analysisSourcesTable).values({
      analysisId: analysis.id,
      sourceId,
      snapshotContent: retrieved.text,
      snapshotHash: hashContent(retrieved.text),
    });
  }

  await db.update(projectsTable).set({ industry: result.industry }).where(eq(projectsTable.id, projectId));

  await recordGenerated({
    userId: project.ownerId!,
    projectId,
    contentType: "business_analysis",
    contentId: String(analysis.id),
    contentHash: hashContent(result),
    summary: `Business analysis for ${projectIdentityLabel(project)}`,
  });

  await db.insert(activityTable).values({
    projectId,
    type: "analysis",
    description: `Business intelligence analysis completed for ${projectIdentityLabel(project)}`,
  });

  notifyAnalysisComplete({ projectId, identityLabel: projectIdentityLabel(project) }).catch(err =>
    req.log.warn({ err }, "Failed to send analysis-complete notification (non-fatal)")
  );

  res.json({
    ...analysis,
    createdAt: analysis.createdAt.toISOString(),
    updatedAt: analysis.updatedAt.toISOString(),
  });
});

router.get("/projects/:id/analysis", async (req, res): Promise<void> => {
  const params = GetBusinessAnalysisParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const [analysis] = await db.select().from(businessAnalysisTable).where(eq(businessAnalysisTable.projectId, params.data.id)).orderBy(desc(businessAnalysisTable.createdAt));
  if (!analysis) {
    res.status(404).json({ error: "No analysis found" });
    return;
  }
  res.json({
    ...analysis,
    createdAt: analysis.createdAt.toISOString(),
    updatedAt: analysis.updatedAt.toISOString(),
  });
});

/**
 * Customer-confirmed business context.
 *
 * Target-market facts the customer states here are authoritative: regenerating
 * the analysis preserves them (see priorConfirmed handling above) instead of
 * letting a model assumption silently overwrite them.
 */
router.patch("/projects/:id/analysis/context", async (req, res): Promise<void> => {
  const params = GetBusinessAnalysisParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const projectId = params.data.id;
  const body = req.body as Record<string, unknown>;
  const allowed = ["targetMarkets", "operatingLocations", "languages", "currencies"] as const;
  const updates: Record<string, string> = {};
  for (const key of allowed) {
    const value = body[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || value.length > 500) {
      res.status(400).json({ error: `${key} must be a string up to 500 characters` });
      return;
    }
    updates[key] = value.trim();
  }
  if (Object.keys(updates).length === 0) {
    res.status(400).json({ error: "Provide at least one of targetMarkets, operatingLocations, languages, currencies" });
    return;
  }

  const [latest] = await db
    .select()
    .from(businessAnalysisTable)
    .where(eq(businessAnalysisTable.projectId, projectId))
    .orderBy(desc(businessAnalysisTable.createdAt))
    .limit(1);
  if (!latest) {
    res.status(404).json({ error: "No analysis found" });
    return;
  }

  const [updated] = await db
    .update(businessAnalysisTable)
    .set({ ...updates, editedAt: new Date(), contextConfirmedAt: new Date() })
    .where(eq(businessAnalysisTable.id, latest.id))
    .returning();

  await db.insert(activityTable).values({
    projectId,
    type: "analysis",
    description: "Business market context confirmed by customer",
  });

  res.json({
    ...updated,
    createdAt: updated.createdAt.toISOString(),
    updatedAt: updated.updatedAt.toISOString(),
  });
});

router.get("/projects/:id/personas", async (req, res): Promise<void> => {
  const params = ListPersonasParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const personas = await db.select().from(personasTable).where(and(eq(personasTable.projectId, params.data.id), isNull(personasTable.supersededAt))).orderBy(desc(personasTable.createdAt));
  res.json(personas.map(p => ({ ...p, createdAt: p.createdAt.toISOString() })));
});

interface PersonaResult {
  name: string;
  age: string;
  gender: string;
  occupation: string;
  income: string;
  location: string;
  interests: string;
  motivations: string;
  objections: string;
  buyingTriggers: string;
  buyingJourney: string;
}

router.post("/projects/:id/personas", requireActiveSubscription, async (req, res): Promise<void> => {
  const params = GeneratePersonasParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const projectId = params.data.id;

  const [project] = await db.select().from(projectsTable).where(eq(projectsTable.id, projectId));
  const [analysis] = await db
    .select()
    .from(businessAnalysisTable)
    .where(eq(businessAnalysisTable.projectId, projectId))
    .orderBy(desc(businessAnalysisTable.createdAt));

  if (!project || !analysis || analysis.status !== "complete") {
    res.status(409).json({ error: "Run business analysis before generating personas" });
    return;
  }

  // Trial counts INDIVIDUAL personas (2 total), never batches. Clamp the batch
  // to whatever remains; block at 0 before contacting the provider. Paid plans
  // keep their existing per-generation semantics unchanged.
  const sub = await resolveSubscription(projectId);
  const isTrial = sub?.effectivePlan === "trial";
  const chargeUnits = isTrial ? Math.min(3, Math.max(0, await getQuotaRemaining(projectId, "personas"))) : 1;
  if (isTrial && chargeUnits <= 0) {
    const denied = await consumeQuota(projectId, "personas", 1);
    res.status(403).json({
      error: denied.allowed
        ? "Trial limit reached: customer persona generation is limited to 2 personas during your trial. Upgrade your plan to continue."
        : denied.message,
    });
    return;
  }
  const requestedPersonas = isTrial ? chargeUnits : 3;
  const personasQuota = await consumeQuota(projectId, "personas", chargeUnits);
  if (!personasQuota.allowed) {
    res.status(403).json({ error: personasQuota.message });
    return;
  }

  let personaResults: PersonaResult[];
  try {
    const response = await generateJson<{ personas: PersonaResult[] }>({
      label: "personas",
      system:
        "You are a senior customer research strategist. You produce specific, realistic buyer personas " +
        "grounded in the actual business context provided. Respond with ONLY a single JSON object, no prose.",
      projectId,
      locale:
        typeof (req.body as { targetLocale?: unknown })?.targetLocale === "string"
          ? (req.body as { targetLocale: string }).targetLocale
          : undefined,
      prompt: `Business: ${project.name} (${projectIdentityLabel(project)})
Industry: ${analysis.industry}
Summary: ${analysis.businessSummary}
Products: ${analysis.products}
Services: ${analysis.services}
Target customers: ${analysis.targetCustomers}
Ideal customer profile: ${analysis.idealCustomerProfile}
Customer pain points: ${analysis.customerPainPoints}
Target markets (geography): ${analysis.targetMarkets ?? "unknown"}
Operating locations: ${analysis.operatingLocations ?? "unknown"}
Languages: ${analysis.languages ?? "unknown"}
Currencies: ${analysis.currencies ?? "unknown"}

Generate exactly ${requestedPersonas} distinct, realistic buyer personas for this specific business. Every persona's location, income, currency, language and buyingJourney must fit the target market above (use "unknown" aspects only when the context is genuinely unknown - never default to the US or another unstated market). Return JSON:
{
  "personas": [
    {
      "name": "descriptive persona label, e.g. 'The Time-Strapped Ops Manager'",
      "age": "age range",
      "gender": "gender or 'Any'",
      "occupation": "specific job title/role",
      "income": "income range",
      "location": "typical location/context",
      "interests": "comma-separated interests relevant to this persona",
      "motivations": "what drives this persona to seek a solution like this business's",
      "objections": "realistic objections this persona would have before buying",
      "buyingTriggers": "events/situations that would trigger this persona to buy",
      "buyingJourney": "a short arrow-separated journey, e.g. 'Awareness -> Research -> Trial -> Purchase'"
    }
  ]
}`,
    });
    personaResults = (response.personas ?? []).slice(0, requestedPersonas);
  } catch (err) {
    await releaseQuota(projectId, "personas", chargeUnits);
    req.log.error({ err }, "Persona generation failed");
    if (sendCustomerFacingAiError(res, err)) return;
    res.status(502).json({ error: "Failed to generate personas" });
    return;
  }
  if (personaResults.length === 0) {
    await releaseQuota(projectId, "personas", chargeUnits);
    res.status(502).json({ error: "Failed to generate personas" });
    return;
  }
  // Only successfully generated personas count: return unused trial units.
  if (isTrial && personaResults.length < chargeUnits) {
    await releaseQuota(projectId, "personas", chargeUnits - personaResults.length);
  }

  // Replace (not append) the current persona set: mark prior active rows
  // superseded so stale personas can never appear as if they were current.
  await db.update(personasTable).set({ supersededAt: new Date() }).where(and(eq(personasTable.projectId, projectId), isNull(personasTable.supersededAt)));

  const inserted = await db.insert(personasTable).values(
    personaResults.map(p => ({ ...p, avatarUrl: null, projectId }))
  ).returning();

  await recordGeneratedBatch({
    userId: req.project!.ownerId!,
    projectId,
    contentType: "personas",
    items: inserted.map((p) => ({
      id: p.id,
      data: { name: p.name, occupation: p.occupation, motivations: p.motivations, objections: p.objections, buyingTriggers: p.buyingTriggers },
      summary: `${p.name} (${p.occupation})`,
    })),
  });

  await db.insert(activityTable).values({
    projectId,
    type: "personas",
    description: `Generated ${inserted.length} customer personas`,
  });

  res.json(inserted.map(p => ({ ...p, createdAt: p.createdAt.toISOString() })));
});

router.get("/projects/:id/strategy", async (req, res): Promise<void> => {
  const params = GetMarketingStrategyParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const [strategy] = await db.select().from(marketingStrategyTable).where(eq(marketingStrategyTable.projectId, params.data.id)).orderBy(desc(marketingStrategyTable.createdAt));
  if (!strategy) {
    res.status(404).json({ error: "No strategy found" });
    return;
  }
  res.json({
    ...strategy,
    createdAt: strategy.createdAt.toISOString(),
    updatedAt: strategy.updatedAt.toISOString(),
  });
});

/* ── Strategy PDF ──────────────────────────────────────────── */

const STRATEGY_PDF_RESOURCES: Record<string, Array<{ name: string; url: string; description: string }>> = {
  "POSITIONING STATEMENT": [
    { name: "Value Proposition Canvas", url: "https://www.strategyzer.com/canvas/value-proposition-canvas", description: "Map your value vs. customer needs" },
    { name: "Obviously Awesome (Book)", url: "https://www.aprildunford.com/obviously-awesome", description: "April Dunford's positioning framework" },
    { name: "HubSpot Positioning Templates", url: "https://offers.hubspot.com/brand-positioning-templates", description: "Free positioning worksheet" },
  ],
  "MESSAGING FRAMEWORK": [
    { name: "StoryBrand Framework", url: "https://storybrand.com/", description: "Clarify your brand message" },
    { name: "Copyhackers", url: "https://copyhackers.com/", description: "Conversion copywriting guides" },
    { name: "Swipe Files", url: "https://www.swipefiles.com/", description: "Best-in-class marketing copy examples" },
  ],
  "BRAND VOICE GUIDE": [
    { name: "Mailchimp Voice & Tone", url: "https://styleguide.mailchimp.com/voice-and-tone/", description: "Gold standard brand voice guide" },
    { name: "Grammarly Style Guide Builder", url: "https://www.grammarly.com/business/learn/how-to-create-brand-style-guide/", description: "Build your content style guide" },
  ],
  "SEO STRATEGY": [
    { name: "Google Search Console", url: "https://search.google.com/search-console", description: "Monitor your site's search performance" },
    { name: "Ahrefs Free Tools", url: "https://ahrefs.com/free-seo-tools", description: "Keyword research & site audit" },
    { name: "Answer the Public", url: "https://answerthepublic.com/", description: "Questions your audience is searching" },
    { name: "Google Keyword Planner", url: "https://ads.google.com/home/tools/keyword-planner/", description: "Search volume & keyword ideas" },
  ],
  "CAMPAIGN STRATEGY": [
    { name: "Meta Ads Manager", url: "https://www.facebook.com/adsmanager", description: "Run Facebook & Instagram campaigns" },
    { name: "Meta Ads Library", url: "https://www.facebook.com/ads/library", description: "Research competitor ad creatives" },
    { name: "LinkedIn Campaign Manager", url: "https://www.linkedin.com/campaignmanager", description: "B2B audience targeting" },
    { name: "Reddit Ads", url: "https://ads.reddit.com/", description: "Reach niche communities organically" },
  ],
  "LEAD GENERATION STRATEGY": [
    { name: "HubSpot CRM (Free)", url: "https://www.hubspot.com/products/crm", description: "Track and manage leads" },
    { name: "Mailchimp", url: "https://mailchimp.com/", description: "Email list building & automation" },
    { name: "ConvertKit", url: "https://convertkit.com/", description: "Creator-focused email marketing" },
    { name: "Hunter.io", url: "https://hunter.io/", description: "Find and verify business emails" },
  ],
  "FUNNEL RECOMMENDATIONS": [
    { name: "Google Analytics 4", url: "https://analytics.google.com/", description: "Track traffic and conversions" },
    { name: "Hotjar", url: "https://www.hotjar.com/", description: "Heatmaps & session recordings" },
    { name: "Microsoft Clarity", url: "https://clarity.microsoft.com/", description: "Free heatmaps and user recordings" },
    { name: "Mixpanel", url: "https://mixpanel.com/", description: "Product & funnel analytics" },
  ],
};

router.get("/projects/:id/strategy/pdf", async (req, res): Promise<void> => {
  const params = GetMarketingStrategyParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }

  const [strategy] = await db.select().from(marketingStrategyTable)
    .where(eq(marketingStrategyTable.projectId, params.data.id))
    .orderBy(desc(marketingStrategyTable.createdAt));
  if (!strategy) { res.status(404).json({ error: "No strategy found" }); return; }

  const project = req.project
    ?? (await db.select().from(projectsTable).where(eq(projectsTable.id, params.data.id)))[0];
  const accountBranding = await getAccountBranding(project?.ownerId ?? null);
  const branding = resolveReportBranding(project, accountBranding);
  const theme = req.query.theme === "light" ? "light" : "dark";

  const buffer = await buildPdfBuffer(async (doc, palette) => {
    const generated = new Date().toUTCString();
    let y = await pdfHeader(doc, "Marketing Strategy", `${project?.name ?? "Project"} · Generated ${generated}`, branding, undefined, palette);

    const sections: [string, string | null][] = [
      ["POSITIONING STATEMENT", strategy.positioningStatement],
      ["MESSAGING FRAMEWORK", strategy.messagingFramework],
      ["BRAND VOICE GUIDE", strategy.brandVoiceGuide],
      ["SEO STRATEGY", strategy.seoStrategy],
      ["CAMPAIGN STRATEGY", strategy.campaignStrategy],
      ["LEAD GENERATION STRATEGY", strategy.leadGenerationStrategy],
      ["FUNNEL RECOMMENDATIONS", strategy.funnelRecommendations],
    ];

    for (const [sectionLabel, content] of sections) {
      if (!content) continue;
      y = pdfSection(doc, sectionLabel, y, branding.primary, palette);
      const subsections = pdfParseSubsections(content);
      for (const { label, body } of subsections) {
        y = pdfSubBlock(doc, label, body, y, branding.primary, palette);
      }
      const sectionResources = STRATEGY_PDF_RESOURCES[sectionLabel];
      if (sectionResources) y = pdfResourceLinks(doc, sectionResources, y, branding.primary, palette);
    }

    stampFooters(doc, branding.footer, generated, palette);
  }, theme);

  const filename = branding.isWhiteLabel
    ? `${branding.filenamePrefix}-strategy.pdf`
    : `strategy-${params.data.id}.pdf`;

  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.send(buffer);
});

interface StrategyResult {
  positioningStatement: string;
  messagingFramework: string;
  brandVoiceGuide: string;
  seoStrategy: string;
  campaignStrategy: string;
  leadGenerationStrategy: string;
  funnelRecommendations: string;
}

router.post("/projects/:id/strategy", requireActiveSubscription, async (req, res): Promise<void> => {
  const params = GenerateMarketingStrategyParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const projectId = params.data.id;

  const [project] = await db.select().from(projectsTable).where(eq(projectsTable.id, projectId));
  const [analysis] = await db
    .select()
    .from(businessAnalysisTable)
    .where(eq(businessAnalysisTable.projectId, projectId))
    .orderBy(desc(businessAnalysisTable.createdAt));

  if (!project || !analysis || analysis.status !== "complete") {
    res.status(409).json({ error: "Run business analysis before generating a marketing strategy" });
    return;
  }

  // Only the current (non-superseded) intelligence may ground a new strategy.
  const personas = await db
    .select()
    .from(personasTable)
    .where(and(eq(personasTable.projectId, projectId), isNull(personasTable.supersededAt)));
  const competitors = await db
    .select()
    .from(competitorsTable)
    .where(and(eq(competitorsTable.projectId, projectId), isNull(competitorsTable.supersededAt)));

  const strategyQuota = await consumeQuota(projectId, "strategy");
  if (!strategyQuota.allowed) {
    res.status(403).json({ error: strategyQuota.message });
    return;
  }
  // Failed strategy generation must not consume the monthly strategy allowance.
  const refundStrategyQuota = createQuotaRefund(projectId, "strategy");

  let strategyData: StrategyResult;
  try {
    strategyData = await generateJson<StrategyResult>({
      label: "marketing-strategy",
      system:
        "You are a senior marketing strategist. You produce specific, actionable marketing strategy grounded " +
        "in the actual business context, personas, and competitor landscape provided. Respond with ONLY a " +
        "single JSON object, no prose.",
      projectId,
      locale:
        typeof (req.body as { targetLocale?: unknown })?.targetLocale === "string"
          ? (req.body as { targetLocale: string }).targetLocale
          : undefined,
      prompt: `Business: ${project.name} (${projectIdentityLabel(project)})
Industry: ${analysis.industry}
Summary: ${analysis.businessSummary}
Unique value proposition: ${analysis.uniqueValueProposition}
Brand positioning: ${analysis.brandPositioning}
Target customers: ${analysis.targetCustomers}
Target markets (geography): ${analysis.targetMarkets ?? "unknown"}
Operating locations: ${analysis.operatingLocations ?? "unknown"}
Languages: ${analysis.languages ?? "unknown"}
Currencies: ${analysis.currencies ?? "unknown"}
Market opportunities: ${analysis.marketOpportunities}
Growth opportunities: ${analysis.growthOpportunities}

Personas: ${personas.length > 0 ? personas.map(p => `${p.name} (${p.occupation})`).join("; ") : "none generated yet"}
Known competitors (current set): ${competitors.length > 0 ? competitors.map(c => `${c.name} [${c.competitorClass ?? "unclassified"}, ${c.market ?? "market unknown"}]`).join("; ") : "none discovered yet"}
All strategy must serve the target market above: channels, examples, keywords, pricing references, currencies and campaign timing must fit that geography and its languages. Never default to the US market.

Return a JSON object with exactly these string fields, specific to THIS business (no generic filler):
{
  "positioningStatement": "a clear positioning statement for this business",
  "messagingFramework": "primary/secondary/tertiary messaging pillars for this business",
  "brandVoiceGuide": "concrete guidance on how this business should sound in its marketing",
  "seoStrategy": "specific keyword/content targets relevant to this business's industry and offering",
  "campaignStrategy": "which channels and campaign types make sense for this business and why",
  "leadGenerationStrategy": "concrete lead generation tactics suited to this business",
  "funnelRecommendations": "TOFU/MOFU/BOFU recommendations tailored to this business"
}`,
    });
  } catch (err) {
    await refundStrategyQuota().catch((relErr) => req.log.error({ err: relErr }, "Failed to refund strategy quota"));
    req.log.error({ err }, "Strategy generation failed");
    if (sendCustomerFacingAiError(res, err)) return;
    res.status(502).json({ error: "Failed to generate marketing strategy" });
    return;
  }

  const existing = await db.select().from(marketingStrategyTable).where(eq(marketingStrategyTable.projectId, projectId));
  let strategy;
  if (existing.length > 0) {
    [strategy] = await db.update(marketingStrategyTable).set({ status: "complete", ...strategyData }).where(eq(marketingStrategyTable.projectId, projectId)).returning();
  } else {
    [strategy] = await db.insert(marketingStrategyTable).values({ projectId, status: "complete", ...strategyData }).returning();
  }

  if (strategy) {
    await recordGenerated({
      userId: req.project!.ownerId!,
      projectId,
      contentType: "marketing_strategy",
      contentId: String(strategy.id),
      contentHash: hashContent(strategyData),
      summary: `Marketing strategy`,
    });
  }

  await db.insert(activityTable).values({
    projectId,
    type: "strategy",
    description: "Marketing strategy generated successfully",
  });

  res.json({
    ...strategy,
    createdAt: strategy!.createdAt.toISOString(),
    updatedAt: strategy!.updatedAt.toISOString(),
  });
});

export default router;
