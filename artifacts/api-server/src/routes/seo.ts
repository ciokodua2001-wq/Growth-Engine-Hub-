import { Router, type IRouter } from "express";
import { eq } from "drizzle-orm";
import { db } from "@workspace/db";
import { seoStrategiesTable } from "@workspace/db";
import { requireProjectOwnershipParam, requireActiveSubscription } from "../lib/authz.js";
import { consumeQuota, createQuotaRefund, meetsMinPlan } from "../lib/planLimits.js";
import { getGroundingContext, renderGroundingBlock } from "../lib/projectContext.js";
import { generateJson } from "../lib/aiJson.js";
import { sendCustomerFacingAiError } from "../lib/aiCustomerError.js";
import { loadSeoAnalytics } from "../lib/seoAnalytics.js";
import {
  loadPublicationRegister,
  normalizeLiveUrl,
  recordPublicationUrl,
  setPublicationStatus,
  verifyPublicationLive,
} from "../lib/publicationRegister.js";

const router: IRouter = Router();

router.param("id", requireProjectOwnershipParam());

// ── GET current SEO strategy ──────────────────────────────────────────────────

router.get("/projects/:id/seo-strategy", async (req, res): Promise<void> => {
  const id = parseInt(req.params["id"] ?? "", 10);
  if (isNaN(id)) { res.status(400).json({ error: "Invalid project id" }); return; }

  const [row] = await db
    .select()
    .from(seoStrategiesTable)
    .where(eq(seoStrategiesTable.projectId, id));

  res.json(row ?? null);
});

// ── GET SEO analytics (keywords, content, pages, provenance) ─────────────────

// ── SEO content & publication register ───────────────────────────────────────
// Generated != published != verified != indexed. Every row carries its proof.

router.get("/projects/:id/seo/publications", async (req, res): Promise<void> => {
  const id = parseInt(req.params["id"] ?? "", 10);
  if (isNaN(id)) { res.status(400).json({ error: "Invalid project id" }); return; }
  const register = await loadPublicationRegister(id);
  res.json(register);
});

function parseKind(raw: unknown): "blog_post" | "comparison_page" | null {
  return raw === "blog_post" || raw === "comparison_page" ? raw : null;
}

router.post("/projects/:id/seo/publications/:kind/:contentId/confirm-url", async (req, res): Promise<void> => {
  const id = parseInt(req.params["id"] ?? "", 10);
  const contentId = parseInt(req.params["contentId"] ?? "", 10);
  const kind = parseKind(req.params["kind"]);
  if (isNaN(id) || isNaN(contentId) || !kind) { res.status(400).json({ error: "Invalid publication reference" }); return; }
  const url = normalizeLiveUrl((req.body as { url?: unknown })?.url);
  if (!url) {
    res.status(400).json({ error: "Enter a valid public http(s) URL for the published content." });
    return;
  }
  const entry = await recordPublicationUrl({ projectId: id, kind, id: contentId, url });
  if (!entry) { res.status(404).json({ error: "Content not found for this project" }); return; }
  res.json(entry);
});

router.post("/projects/:id/seo/publications/:kind/:contentId/status", async (req, res): Promise<void> => {
  const id = parseInt(req.params["id"] ?? "", 10);
  const contentId = parseInt(req.params["contentId"] ?? "", 10);
  const kind = parseKind(req.params["kind"]);
  const status = (req.body as { status?: unknown })?.status;
  if (isNaN(id) || isNaN(contentId) || !kind) { res.status(400).json({ error: "Invalid publication reference" }); return; }
  if (status !== "draft" && status !== "ready_to_publish" && status !== "failed") {
    res.status(400).json({ error: "status must be draft, ready_to_publish or failed" });
    return;
  }
  const entry = await setPublicationStatus({ projectId: id, kind, id: contentId, status });
  if (!entry) { res.status(404).json({ error: "Content not found for this project" }); return; }
  res.json(entry);
});

router.post("/projects/:id/seo/publications/:kind/:contentId/verify", async (req, res): Promise<void> => {
  const id = parseInt(req.params["id"] ?? "", 10);
  const contentId = parseInt(req.params["contentId"] ?? "", 10);
  const kind = parseKind(req.params["kind"]);
  if (isNaN(id) || isNaN(contentId) || !kind) { res.status(400).json({ error: "Invalid publication reference" }); return; }
  const result = await verifyPublicationLive({ projectId: id, kind, id: contentId });
  res.json(result);
});

router.get("/projects/:id/seo/analytics", async (req, res): Promise<void> => {
  const id = parseInt(req.params["id"] ?? "", 10);
  if (isNaN(id)) { res.status(400).json({ error: "Invalid project id" }); return; }
  const snapshot = await loadSeoAnalytics(id);
  res.json(snapshot);
});

// ── POST generate / regenerate SEO strategy ───────────────────────────────────

router.post(
  "/projects/:id/seo-strategy/generate",
  requireActiveSubscription,
  async (req, res): Promise<void> => {
    const id = parseInt(String(req.params["id"] ?? ""), 10);
    if (isNaN(id)) { res.status(400).json({ error: "Invalid project id" }); return; }

    if (!req.isPlatformOwner && !meetsMinPlan(req.project?.plan ?? "trial", "starter")) {
      res.status(403).json({
        error: "AI SEO Strategy Builder requires a paid plan. Upgrade to unlock.",
      });
      return;
    }

    const ctx = await getGroundingContext(id);
    if (!ctx) {
      res.status(409).json({
        error: "Business analysis must be complete before generating an SEO strategy. Run the website analysis first.",
      });
      return;
    }

    // Reserve only once the request is actually serviceable (a 409 must never
    // burn the allowance) and refund it if generation fails below.
    const quota = await consumeQuota(id, "seo_strategy");
    if (!quota.allowed) { res.status(403).json({ error: quota.message }); return; }
    const refundSeoStrategyQuota = createQuotaRefund(id, "seo_strategy");

    const businessName = ctx.project.name ?? "this business";

    // NOTE: Keep this prompt concise - every list below is a fixed length so
    // the schema itself stays bounded. maxTokens is set well above what this
    // schema needs (this is the largest structured-JSON schema in the app) to
    // leave headroom for Gemini's thinking tokens without truncating the
    // actual JSON output (see aiJson.ts's thinkingLevel handling).
    const prompt = `You are an elite SEO and GEO (Generative Engine Optimization) strategist.

${renderGroundingBlock(ctx)}

Generate a specific SEO strategy for ${businessName}. Keep every string value to one concise sentence.

Accuracy rules: overallScore and readinessScore are your own AI assessments based on the business context and website evidence provided, not measured audit scores. "difficulty" is a qualitative estimate, not verified keyword-tool data. Never state or imply search volumes, rankings, traffic numbers, backlink counts or domain-authority scores unless they appear in the grounding context. Base every recommendation on this specific business - no generic filler.

Return ONLY a raw JSON object - no markdown, no code fences, no text outside the JSON:
{
  "overallScore": <integer 0-100>,
  "summary": "<2 sentence executive summary of the top SEO opportunity>",
  "priorityActions": ["<action 1>", "<action 2>", "<action 3>", "<action 4>", "<action 5>"],
  "traditionalSeo": {
    "strengths": ["<strength 1>", "<strength 2>"],
    "gaps": ["<gap 1>", "<gap 2>", "<gap 3>"],
    "keywordOpportunities": [
      { "keyword": "<phrase>", "intent": "informational|commercial|transactional|navigational", "difficulty": "low|medium|high", "opportunity": "<one sentence>" },
      { "keyword": "<phrase>", "intent": "informational|commercial|transactional|navigational", "difficulty": "low|medium|high", "opportunity": "<one sentence>" },
      { "keyword": "<phrase>", "intent": "informational|commercial|transactional|navigational", "difficulty": "low|medium|high", "opportunity": "<one sentence>" },
      { "keyword": "<phrase>", "intent": "informational|commercial|transactional|navigational", "difficulty": "low|medium|high", "opportunity": "<one sentence>" },
      { "keyword": "<phrase>", "intent": "informational|commercial|transactional|navigational", "difficulty": "low|medium|high", "opportunity": "<one sentence>" }
    ],
    "contentGapAnalysis": ["<topic 1>", "<topic 2>", "<topic 3>"],
    "topicClusters": [
      { "pillar": "<pillar 1>", "spokes": ["<spoke>", "<spoke>", "<spoke>"] },
      { "pillar": "<pillar 2>", "spokes": ["<spoke>", "<spoke>", "<spoke>"] },
      { "pillar": "<pillar 3>", "spokes": ["<spoke>", "<spoke>", "<spoke>"] }
    ],
    "localSeo": {
      "applicable": <true|false>,
      "recommendations": ["<recommendation>", "<recommendation>"]
    },
    "technicalChecklist": ["<item 1>", "<item 2>", "<item 3>"],
    "linkBuildingOpportunities": ["<opportunity 1>", "<opportunity 2>"]
  },
  "geoStrategy": {
    "readinessScore": <integer 0-100>,
    "readinessSummary": "<2 sentence assessment>",
    "eatSignals": {
      "expertise": "<one sentence>",
      "authority": "<one sentence>",
      "trustworthiness": "<one sentence>"
    },
    "contentStructureRecommendations": ["<recommendation 1>", "<recommendation 2>"],
    "aiCitationRecommendations": ["<recommendation 1>", "<recommendation 2>"],
    "platformSpecific": {
      "chatgpt": ["<tip 1>", "<tip 2>"],
      "perplexity": ["<tip 1>", "<tip 2>"],
      "gemini": ["<tip 1>", "<tip 2>"],
      "claude": ["<tip 1>", "<tip 2>"]
    },
    "schemaMarkupPriorities": ["<schema type 1>", "<schema type 2>"],
    "faqOpportunities": ["<faq topic 1>", "<faq topic 2>"]
  },
  "competitorVisibility": {
    "likelyGaps": ["<gap 1>", "<gap 2>"],
    "opportunities": ["<opportunity 1>", "<opportunity 2>"]
  },
  "authorityBuilding": ["<recommendation 1>", "<recommendation 2>"],
  "ninetyDayRoadmap": [
    { "phase": "Days 1-30", "theme": "<theme>", "actions": ["<action>", "<action>", "<action>"] },
    { "phase": "Days 31-60", "theme": "<theme>", "actions": ["<action>", "<action>", "<action>"] },
    { "phase": "Days 61-90", "theme": "<theme>", "actions": ["<action>", "<action>", "<action>"] }
  ]
}`;

    try {
      const strategy = await generateJson<Record<string, unknown>>({
        projectId: id,
        locale:
          typeof (req.body as { targetLocale?: unknown })?.targetLocale === "string"
            ? (req.body as { targetLocale: string }).targetLocale
            : undefined,
        label: "seo-geo-strategy",
        system: "You are an elite SEO and GEO strategist. Return ONLY a raw JSON object - no markdown, no code fences, no text outside the JSON braces. Keep every string value to one concise sentence. Replace every placeholder with real, specific content for this business.",
        prompt,
        maxTokens: 8000,
      });

      const [saved] = await db
        .insert(seoStrategiesTable)
        .values({ projectId: id, status: "complete", strategy })
        .onConflictDoUpdate({
          target: seoStrategiesTable.projectId,
          set: { status: "complete", strategy, errorMessage: null, updatedAt: new Date() },
        })
        .returning();

      res.json(saved);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Generation failed";
      await refundSeoStrategyQuota().catch((relErr) => req.log.error({ err: relErr }, "Failed to refund SEO strategy quota"));
      await db
        .insert(seoStrategiesTable)
        .values({ projectId: id, status: "failed", errorMessage: msg })
        .onConflictDoUpdate({
          target: seoStrategiesTable.projectId,
          set: { status: "failed", errorMessage: msg, updatedAt: new Date() },
        })
        .catch(() => {});
      if (sendCustomerFacingAiError(res, err)) return;
      res.status(500).json({ error: "Failed to generate SEO strategy. Please try again." });
    }
  },
);

export default router;
