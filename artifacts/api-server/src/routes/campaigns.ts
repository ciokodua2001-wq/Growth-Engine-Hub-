import { Router, type IRouter } from "express";
import { ne, eq, desc, and, sql, inArray } from "drizzle-orm";
import { resolveProjectOutputLanguage, resolveEffectiveOutputLanguage, OutputLanguageMismatchError } from "../lib/outputLanguage.js";
import { db } from "@workspace/db";
import { campaignsTable, assetsTable, reportsTable, agentMessagesTable, activityTable, competitorsTable, socialPostsTable, emailCampaignsTable, adCreativesTable, videosTable, projectsTable, contentTable, connectedAdAccountsTable, adPlatformActionsTable, campaignReservationsTable } from "@workspace/db";
import { consumeQuota, createQuotaRefund, getQuotaRemaining, releaseQuota, meetsMinPlan, type PlanFeature } from "../lib/planLimits.js";
import { reserveCampaignQuota, releaseCampaignReservation, heartbeatCampaignReservation, type CampaignDeliverableIds } from "../lib/campaignReservation.js";
import { buildTrialOperationKey, hashRequestContent } from "../lib/operationKey.js";
import { aggregateCampaignMetrics, hasVerifiedData, type CampaignMetricRow } from "../lib/campaignMetrics.js";
import { TRIAL_MAX_VIDEO_BATCH } from "../lib/trialLimits.js";
import { generateJson, generateJsonFast } from "../lib/aiJson.js";
import { sendCustomerFacingAiError, isCustomerFacingAiError } from "../lib/aiCustomerError.js";
import { getGroundingContext, renderGroundingBlock, type GroundingContext } from "../lib/projectContext.js";
import {
  generateSocialPosts,
  generateEmailCampaign,
  generateVideoBlueprints,
  generateAdCreatives,
  generateCompetitors,
} from "../lib/contentGenerators.js";
import {
  ListCampaignsParams,
  CreateCampaignParams,
  CreateCampaignBody,
  GetCampaignParams,
  UpdateCampaignParams,
  UpdateCampaignBody,
  GetCampaignPerformanceParams,
  ListAssetsParams,
  GetProjectAnalyticsParams,
  ListReportsParams,
  GenerateReportParams,
  GenerateReportBody,
  AgentChatParams,
  AgentChatBody,
  GetAgentHistoryParams,
} from "@workspace/api-zod";
import { requireProjectOwnershipParam, requireActiveSubscription } from "../lib/authz.js";
import { resolveReportBranding } from "../lib/reportBranding.js";
import { buildPdfBuffer, pdfHeader, stampFooters, PDF_W } from "../lib/reportPdf.js";
import { loadSeoAnalytics, describeSeoIntelligence } from "../lib/seoAnalytics.js";
import { getAccountBranding } from "../lib/accountBranding.js";

const router: IRouter = Router();

// Only provider sync jobs populate measured campaign performance.
const isProviderSynced = (source: string) => source === "meta" || source === "google_ads";

router.param("id", requireProjectOwnershipParam());

// Campaigns
router.get("/projects/:id/campaigns", async (req, res): Promise<void> => {
  const params = ListCampaignsParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  const campaigns = await db.select().from(campaignsTable).where(eq(campaignsTable.projectId, params.data.id)).orderBy(desc(campaignsTable.createdAt));
  res.json(campaigns.map(c => ({
    ...c,
    budget: c.budget != null ? Number(c.budget) : null,
    spent: c.spent != null ? Number(c.spent) : null,
    // Manual campaign rows historically contained generated demo numbers. Only
    // surface performance values synced from an ad provider.
    impressions: isProviderSynced(c.source) ? c.impressions : null,
    clicks: isProviderSynced(c.source) ? c.clicks : null,
    conversions: isProviderSynced(c.source) ? c.conversions : null,
    roas: isProviderSynced(c.source) && c.roas != null ? Number(c.roas) : null,
    ctr: isProviderSynced(c.source) && c.ctr != null ? Number(c.ctr) : null,
    cpc: isProviderSynced(c.source) && c.cpc != null ? Number(c.cpc) : null,
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt.toISOString(),
  })));
});

// ── AI Campaign Strategist ───────────────────────────────────────────────────
// Day-one, grounded campaign opportunities derived from the business analysis.
// Works WITHOUT a connected ad account. A short in-memory cache avoids
// regenerating (and re-billing) on every page load; pass ?refresh=1 to force a
// fresh plan. Recommendations are strictly grounded - no invented statistics,
// audience sizes, forecasts, or expected returns.
const strategistCache = new Map<number, { data: unknown; expiresAt: number }>();
const STRATEGIST_TTL_MS = 30 * 60 * 1000;

router.get("/projects/:id/campaigns/strategist", requireActiveSubscription, async (req, res): Promise<void> => {
  const params = ListCampaignsParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  const projectId = params.data.id;

  if (!req.isPlatformOwner && !meetsMinPlan(req.project?.plan ?? "trial", "get-going")) {
    res.status(403).json({ error: "AI Campaign Strategist is available on the Get-Going plan and higher." });
    return;
  }

  const forceRefresh = String((req.query as Record<string, unknown>).refresh ?? "") === "1";
  const cached = strategistCache.get(projectId);
  if (!forceRefresh && cached && cached.expiresAt > Date.now()) {
    res.json(cached.data);
    return;
  }

  const ctx = await getGroundingContext(projectId);
  if (!ctx) {
    res.status(409).json({ error: "Run your business analysis first - the strategist needs your market context to recommend campaigns." });
    return;
  }

  const businessName = ctx.project.name ?? "this business";
  const prompt = `You are a senior growth marketing strategist for ${businessName}. Using ONLY the business context below, propose the 3 highest-leverage campaigns this business should run NOW. Every recommendation must be executable through a platform that can generate ad copy, social posts, email, and short video commercials.

${renderGroundingBlock(ctx)}

Return ONLY valid JSON (no markdown, no code fences):
{
  "strategicInsight": "<2-3 sentences: the single most important growth priority right now, grounded in the business context>",
  "opportunities": [
    {
      "title": "<short punchy campaign name>",
      "platform": "<Google Search | Meta Ads | YouTube | TikTok | Email>",
      "campaignType": "<Lead generation | Customer acquisition | Awareness and consideration | Retention>",
      "priority": "High | Medium | Low",
      "description": "<1-2 sentences: who to target and what the campaign does>",
      "suggestedBudgetMin": <integer USD per day, low end of a test range>,
      "suggestedBudgetMax": <integer USD per day, high end of a test range>,
      "primaryKpi": "<e.g. Cost per signup, Cost per lead, Click-through rate>",
      "testDurationDays": <integer number of days>,
      "funnelStage": "Awareness | Consideration | Conversion | Retention",
      "creativeFormat": "<e.g. 15-second commercial, Product demonstration, Search ad copy, Carousel>",
      "why": "<1-2 sentences grounded in the business context and competitors>"
    }
  ]
}

HARD RULES:
- Ground EVERYTHING in the business context above. NEVER invent competitor statistics, audience sizes, conversion rates, revenue forecasts, ROI, or expected returns.
- Budgets are SUGGESTED TEST RANGES (USD/day) only and are hypothetical - never imply guaranteed performance.
- Exactly 3 opportunities, ordered by priority (High first); at least one must be High.
- Recommend only channels this platform can execute: paid ad copy, social posts, email, short video commercials.`;

  try {
    const result = await generateJson<Record<string, unknown>>({
      projectId,
      locale:
        typeof (req.body as { targetLocale?: unknown })?.targetLocale === "string"
          ? (req.body as { targetLocale: string }).targetLocale
          : undefined,
      label: "campaign-strategy",
      system: "You are a senior growth marketing strategist. Return only valid JSON. Ground every recommendation in the provided business context and never invent statistics, forecasts, or guaranteed returns.",
      prompt,
    });
    const raw = result as { strategicInsight?: unknown; opportunities?: unknown };
    const opportunities = Array.isArray(raw.opportunities) ? raw.opportunities : [];
    const payload = {
      strategicInsight: typeof raw.strategicInsight === "string" ? raw.strategicInsight : "",
      opportunities,
      generatedAt: new Date().toISOString(),
    };
    strategistCache.set(projectId, { data: payload, expiresAt: Date.now() + STRATEGIST_TTL_MS });
    res.json(payload);
  } catch (err) {
    if (sendCustomerFacingAiError(res, err)) return;
    res.status(502).json({ error: "Could not generate a campaign strategy right now. Please try again." });
  }
});

// Generate ad copy written to a platform's exact character limits (complete
// phrases, never mid-word cuts) so the publish handoff pre-fills ready-to-run
// copy instead of slicing a longer headline.
function fitToLimit(text: string, max: number): string {
  const t = (text ?? "").trim().replace(/\s+/g, " ");
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > 0 ? cut.slice(0, lastSpace) : cut).replace(/[.,;:!?-]+$/, "").trim();
}

router.post("/projects/:id/ads/platform-copy", requireActiveSubscription, async (req, res): Promise<void> => {
  const params = ListCampaignsParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  const projectId = params.data.id;
  const body = (req.body ?? {}) as { platform?: unknown; context?: unknown };
  const platform = body.platform === "meta" ? "meta" : "google";
  const context = typeof body.context === "string" ? body.context.trim().slice(0, 300) : "";
  const hMax = platform === "google" ? 30 : 25;
  const dMax = platform === "google" ? 90 : 125;

  const ctx = await getGroundingContext(projectId);
  if (!ctx) { res.status(409).json({ error: "Complete your business analysis first - ad copy needs your market context." }); return; }

  const platformLabel = platform === "google" ? "Google Search" : "Meta Ads";
  const prompt = `Write ONE high-converting ${platformLabel} ad for ${ctx.project.name}, grounded in the business context below${context ? `, for this campaign: "${context}"` : ""}.

${renderGroundingBlock(ctx)}

Return ONLY valid JSON:
{ "headline": "a COMPLETE punchy phrase, ${hMax} characters or fewer", "description": "a COMPLETE sentence or two, ${dMax} characters or fewer" }

HARD RULES:
- headline MUST be ${hMax} characters or fewer; description MUST be ${dMax} characters or fewer.
- Never truncate mid-word and never end on a dangling word. Write copy that fits the limit naturally.
- No surrounding quotes, no ellipsis, no emojis.`;

  try {
    const result = await generateJson<{ headline?: unknown; description?: unknown }>({
      projectId,
      locale:
        typeof (req.body as { targetLocale?: unknown })?.targetLocale === "string"
          ? (req.body as { targetLocale: string }).targetLocale
          : undefined,
      label: "campaign-ad-copy",
      system: "You write ad copy that fits exact character limits with complete phrases. Return only valid JSON.",
      prompt,
    });
    const headline = fitToLimit(typeof result.headline === "string" ? result.headline : "", hMax);
    const description = fitToLimit(typeof result.description === "string" ? result.description : "", dMax);
    if (!headline) { res.status(502).json({ error: "Could not generate ad copy. Please try again." }); return; }
    res.json({ headline, description });
  } catch (err) {
    if (sendCustomerFacingAiError(res, err)) return;
    res.status(502).json({ error: "Could not generate ad copy. Please try again." });
  }
});

// Autonomous optimizer decisions (recommendations + applied actions, cross-platform).
router.get("/projects/:id/autonomous/decisions", async (req, res): Promise<void> => {
  const projectId = req.project!.id;
  const decisions = await db.select().from(adPlatformActionsTable)
    .where(and(
      eq(adPlatformActionsTable.projectId, projectId),
      sql`${adPlatformActionsTable.actionType} LIKE ${"AUTONOMOUS_%"}`
    ))
    .orderBy(desc(adPlatformActionsTable.createdAt))
    .limit(100);
  res.json({ decisions: decisions.map(d => ({ ...d, createdAt: d.createdAt.toISOString() })) });
});

router.post("/projects/:id/campaigns", requireActiveSubscription, async (req, res): Promise<void> => {
  const params = CreateCampaignParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  const parsed = CreateCampaignBody.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; }

  const projectId = params.data.id;

  const [campaign] = await db.insert(campaignsTable).values({
    projectId,
    name: parsed.data.name,
    platform: parsed.data.platform,
    status: "draft",
    budget: parsed.data.budget ? String(parsed.data.budget) : null,
    spent: "0",
  }).returning();

  await db.insert(activityTable).values({
    projectId,
    type: "campaign",
    description: `Created ${parsed.data.platform} campaign: ${parsed.data.name}`,
  });

  res.status(201).json({
    ...campaign,
    budget: campaign.budget != null ? Number(campaign.budget) : null,
    spent: campaign.spent != null ? Number(campaign.spent) : null,
    impressions: isProviderSynced(campaign.source) ? campaign.impressions : null,
    clicks: isProviderSynced(campaign.source) ? campaign.clicks : null,
    conversions: isProviderSynced(campaign.source) ? campaign.conversions : null,
    roas: isProviderSynced(campaign.source) && campaign.roas != null ? Number(campaign.roas) : null,
    ctr: isProviderSynced(campaign.source) && campaign.ctr != null ? Number(campaign.ctr) : null,
    cpc: isProviderSynced(campaign.source) && campaign.cpc != null ? Number(campaign.cpc) : null,
    createdAt: campaign.createdAt.toISOString(),
    updatedAt: campaign.updatedAt.toISOString(),
  });
});

router.get("/projects/:id/campaigns/:campaignId", async (req, res): Promise<void> => {
  const params = GetCampaignParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  const [campaign] = await db.select().from(campaignsTable).where(and(eq(campaignsTable.id, params.data.campaignId), eq(campaignsTable.projectId, params.data.id)));
  if (!campaign) { res.status(404).json({ error: "Campaign not found" }); return; }
  res.json({
    ...campaign,
    budget: campaign.budget != null ? Number(campaign.budget) : null,
    spent: campaign.spent != null ? Number(campaign.spent) : null,
    impressions: isProviderSynced(campaign.source) ? campaign.impressions : null,
    clicks: isProviderSynced(campaign.source) ? campaign.clicks : null,
    conversions: isProviderSynced(campaign.source) ? campaign.conversions : null,
    roas: isProviderSynced(campaign.source) && campaign.roas != null ? Number(campaign.roas) : null,
    ctr: isProviderSynced(campaign.source) && campaign.ctr != null ? Number(campaign.ctr) : null,
    cpc: isProviderSynced(campaign.source) && campaign.cpc != null ? Number(campaign.cpc) : null,
    createdAt: campaign.createdAt.toISOString(),
    updatedAt: campaign.updatedAt.toISOString(),
  });
});

router.patch("/projects/:id/campaigns/:campaignId", async (req, res): Promise<void> => {
  const params = UpdateCampaignParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  const parsed = UpdateCampaignBody.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; }
  const updateData: Record<string, unknown> = { ...parsed.data };
  if (parsed.data.budget != null) updateData.budget = String(parsed.data.budget);
  const [campaign] = await db.update(campaignsTable).set(updateData).where(and(eq(campaignsTable.id, params.data.campaignId), eq(campaignsTable.projectId, params.data.id))).returning();
  if (!campaign) { res.status(404).json({ error: "Campaign not found" }); return; }
  res.json({
    ...campaign,
    budget: campaign.budget != null ? Number(campaign.budget) : null,
    spent: campaign.spent != null ? Number(campaign.spent) : null,
    impressions: isProviderSynced(campaign.source) ? campaign.impressions : null,
    clicks: isProviderSynced(campaign.source) ? campaign.clicks : null,
    conversions: isProviderSynced(campaign.source) ? campaign.conversions : null,
    roas: isProviderSynced(campaign.source) && campaign.roas != null ? Number(campaign.roas) : null,
    ctr: isProviderSynced(campaign.source) && campaign.ctr != null ? Number(campaign.ctr) : null,
    cpc: isProviderSynced(campaign.source) && campaign.cpc != null ? Number(campaign.cpc) : null,
    createdAt: campaign.createdAt.toISOString(),
    updatedAt: campaign.updatedAt.toISOString(),
  });
});

router.get("/projects/:id/campaigns/:campaignId/performance", async (req, res): Promise<void> => {
  const params = GetCampaignPerformanceParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  const [campaign] = await db.select().from(campaignsTable).where(and(eq(campaignsTable.id, params.data.campaignId), eq(campaignsTable.projectId, params.data.id)));

  if (!campaign) { res.status(404).json({ error: "Campaign not found" }); return; }

  const providerSynced = isProviderSynced(campaign.source);
  const spend = providerSynced && campaign.spent != null ? Number(campaign.spent) : null;
  const roas = providerSynced && campaign.roas != null ? Number(campaign.roas) : null;
  const conversions = providerSynced ? campaign.conversions : null;
  res.json({
    campaignId: params.data.campaignId,
    period: "last_30_days",
    impressions: providerSynced ? campaign.impressions : null,
    clicks: providerSynced ? campaign.clicks : null,
    conversions,
    spend,
    // Revenue is not stored as a measured metric; never derive it from spend and ROAS.
    revenue: null,
    roas,
    ctr: providerSynced && campaign.ctr != null ? Number(campaign.ctr) : null,
    cpc: providerSynced && campaign.cpc != null ? Number(campaign.cpc) : null,
    cpa: spend != null && conversions != null && conversions > 0 ? spend / conversions : null,
  });
});

// Assets
router.get("/projects/:id/assets", async (req, res): Promise<void> => {
  const params = ListAssetsParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  const assets = await db.select().from(assetsTable).where(eq(assetsTable.projectId, params.data.id)).orderBy(desc(assetsTable.createdAt));
  res.json(assets.map(a => ({ ...a, createdAt: a.createdAt.toISOString() })));
});

// Analytics
router.get("/projects/:id/analytics", async (req, res): Promise<void> => {
  const params = GetProjectAnalyticsParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  const projectId = params.data.id;

  const thirtyDaysAgo = new Date();
  thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

  try {
    const [campaignAgg, socialAgg, emailAgg, contentCount, videoCount, adCount, connectedAccounts, dailyActivity] =
      await Promise.all([
        db.select({
          totalSpent:      sql<string>`SUM(${campaignsTable.spent}::numeric) FILTER (WHERE ${campaignsTable.source} IN ('meta', 'google_ads'))`,
          avgRoas:         sql<string>`AVG(${campaignsTable.roas}::numeric) FILTER (WHERE ${campaignsTable.source} IN ('meta', 'google_ads'))`,
          totalImpressions:sql<string>`SUM(${campaignsTable.impressions}) FILTER (WHERE ${campaignsTable.source} IN ('meta', 'google_ads'))`,
          totalClicks:     sql<string>`SUM(${campaignsTable.clicks}) FILTER (WHERE ${campaignsTable.source} IN ('meta', 'google_ads'))`,
          totalConversions:sql<string>`SUM(${campaignsTable.conversions}) FILTER (WHERE ${campaignsTable.source} IN ('meta', 'google_ads'))`,
          activeCampaigns: sql<string>`COUNT(CASE WHEN ${campaignsTable.status} = 'active' THEN 1 END)`,
        }).from(campaignsTable).where(eq(campaignsTable.projectId, projectId)),

        db.select({
          publishedPosts: sql<string>`COUNT(CASE WHEN ${socialPostsTable.status} = 'published' THEN 1 END)`,
          totalReach:     sql<string>`COALESCE(SUM(${socialPostsTable.statsReach}), 0)`,
          totalLikes:     sql<string>`COALESCE(SUM(${socialPostsTable.statsLikes}), 0)`,
          totalComments:  sql<string>`COALESCE(SUM(${socialPostsTable.statsComments}), 0)`,
        }).from(socialPostsTable).where(eq(socialPostsTable.projectId, projectId)),

        db.select({
          sentCampaigns:  sql<string>`COUNT(CASE WHEN ${emailCampaignsTable.status} = 'sent' THEN 1 END)`,
          totalRecipients:sql<string>`COALESCE(SUM(CASE WHEN ${emailCampaignsTable.status} = 'sent' THEN ${emailCampaignsTable.recipientCount} ELSE 0 END), 0)`,
        }).from(emailCampaignsTable).where(eq(emailCampaignsTable.projectId, projectId)),

        db.select({ count: sql<string>`COUNT(*)` }).from(contentTable).where(eq(contentTable.projectId, projectId)),
        db.select({ count: sql<string>`COUNT(*)` }).from(videosTable).where(eq(videosTable.projectId, projectId)),
        db.select({ count: sql<string>`COUNT(*)` }).from(adCreativesTable).where(and(eq(adCreativesTable.projectId, projectId), ne(adCreativesTable.status, "quarantined_placeholder"))),

        db.select({ provider: connectedAdAccountsTable.provider })
          .from(connectedAdAccountsTable)
          .where(eq(connectedAdAccountsTable.projectId, projectId)),

        db.execute(sql`
          SELECT
            date_trunc('day', created_at AT TIME ZONE 'UTC') AS day,
            COUNT(*) AS count
          FROM (
            SELECT created_at FROM social_posts   WHERE project_id = ${projectId} AND created_at >= ${thirtyDaysAgo}
            UNION ALL
            SELECT created_at FROM content        WHERE project_id = ${projectId} AND created_at >= ${thirtyDaysAgo}
            UNION ALL
            SELECT created_at FROM ad_creatives   WHERE project_id = ${projectId} AND created_at >= ${thirtyDaysAgo}
            UNION ALL
            SELECT created_at FROM videos         WHERE project_id = ${projectId} AND created_at >= ${thirtyDaysAgo}
          ) combined
          GROUP BY day
          ORDER BY day ASC
        `),
      ]);

    const camp   = campaignAgg[0]  ?? {};
    const social = socialAgg[0]    ?? {};
    const email  = emailAgg[0]     ?? {};

    const adSpend = camp.totalSpent == null ? null : parseFloat(String(camp.totalSpent));
    const roas    = camp.avgRoas == null ? null : Math.round(parseFloat(String(camp.avgRoas)) * 100) / 100;

    // Build a 30-day zero-filled chart from real daily activity
    const activityByDay = new Map<string, number>();
    for (const row of (dailyActivity.rows as Array<{ day: unknown; count: unknown }>)) {
      const d   = row.day instanceof Date ? row.day : new Date(String(row.day));
      const key = d.toISOString().split("T")[0];
      activityByDay.set(key, Number(row.count));
    }
    const chartData = Array.from({ length: 30 }, (_, i) => {
      const d = new Date();
      d.setDate(d.getDate() - (29 - i));
      const dateStr = d.toISOString().split("T")[0];
      return { date: dateStr, value: activityByDay.get(dateStr) ?? 0, label: "Activity" };
    });

    const socialReach      = Number(social.totalReach     ?? 0);
    const socialEngagement = Number(social.totalLikes     ?? 0) + Number(social.totalComments ?? 0);

    const seo = await loadSeoAnalytics(projectId).catch(() => null);

    res.json({
      projectId,
      period: "last_30_days",
      // Paid ads
      adSpend,
      roas,
      impressions:      camp.totalImpressions == null ? null : Number(camp.totalImpressions),
      clicks:           camp.totalClicks == null ? null : Number(camp.totalClicks),
      conversions:      camp.totalConversions == null ? null : Number(camp.totalConversions),
      activeCampaigns:  Number(camp.activeCampaigns    ?? 0),
      revenue: null,
      // Social
      socialReach,
      socialEngagement,
      publishedPosts:   Number(social.publishedPosts   ?? 0),
      // Email
      emailRecipients:  Number(email.totalRecipients   ?? 0),
      sentCampaigns:    Number(email.sentCampaigns     ?? 0),
      // No Resend engagement-event ingestion exists yet; legacy values may be synthetic.
      emailOpenRate:    null,
      // Content
      contentPieces:    Number(contentCount[0]?.count  ?? 0),
      videosCreated:    Number(videoCount[0]?.count    ?? 0),
      adsGenerated:     Number(adCount[0]?.count       ?? 0),
      // Connected platforms
      connectedPlatforms: connectedAccounts.map(a => a.provider),
      // Chart
      chartData,
      // Legacy compat
      websiteTraffic:   socialReach,
      leads:            camp.totalConversions == null ? null : Number(camp.totalConversions),
      // SEO intelligence (see lib/seoAnalytics.ts for provenance)
      seo,
    });
  } catch (err) {
    req.log.error({ err }, "GET /projects/:id/analytics failed");
    res.status(500).json({ error: "Failed to load analytics" });
  }
});

// Reports
router.get("/projects/:id/reports", async (req, res): Promise<void> => {
  const params = ListReportsParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  const reports = await db.select().from(reportsTable).where(eq(reportsTable.projectId, params.data.id)).orderBy(desc(reportsTable.createdAt));
  res.json(reports.map(r => ({ ...r, createdAt: r.createdAt.toISOString() })));
});

/* ── Campaign Report PDF ───────────────────────────────────── */

router.get("/projects/:id/reports/:reportId/pdf", async (req, res): Promise<void> => {
  const projectId = parseInt(req.params.id as string, 10);
  const reportId = parseInt(req.params.reportId as string, 10);
  if (isNaN(projectId) || isNaN(reportId)) {
    res.status(400).json({ error: "Invalid project or report ID" });
    return;
  }

  const [report] = await db.select().from(reportsTable)
    .where(eq(reportsTable.id, reportId));
  if (!report || report.projectId !== projectId) {
    res.status(404).json({ error: "Report not found" });
    return;
  }

  const proj = req.project
    ?? (await db.select().from(projectsTable).where(eq(projectsTable.id, projectId)))[0];

  const accountBranding = await getAccountBranding(proj?.ownerId ?? null);
  const branding = resolveReportBranding(proj, accountBranding);
  const theme = req.query.theme === "light" ? "light" : "dark";

  const buffer = await buildPdfBuffer(async (doc, palette) => {
    const generated = new Date().toUTCString();
    const reportTitle = `${(report.type ?? "Campaign").charAt(0).toUpperCase() + (report.type ?? "Campaign").slice(1)} Performance Report`;
    const periodLabel = report.period ?? "Monthly";

    let y = await pdfHeader(doc, reportTitle, `${req.project!.name} · Period: ${periodLabel} · Generated ${generated}`, branding, undefined, palette);

    const section = (label: string) => {
      if (y + 40 > doc.page.height - 55) { doc.addPage(); y = 55; }
      doc.font("Helvetica-Bold").fontSize(10).fillColor(branding.primary).text(label, 60, y, { width: PDF_W });
      y = doc.y + 5;
      doc.moveTo(60, y).lineTo(535, y).strokeColor(branding.primary).lineWidth(0.4).stroke();
      y += 8;
    };

    // KPI Trends table (fixed columns, WinAnsi-safe labels only).
    let kpiTrends: Array<{ metric: string; value: number | null; change: number | null; trend: string }> = [];
    if (report.kpiTrends) {
      try {
        const parsed = JSON.parse(report.kpiTrends);
        if (Array.isArray(parsed)) kpiTrends = parsed;
      } catch {
        kpiTrends = [];
      }
    }
    if (kpiTrends.length > 0) {
      section("KEY PERFORMANCE INDICATORS");
      const colX = [60, 220, 340, 435];
      const headers = ["Metric", "Value", "Change", "Trend"];
      doc.font("Helvetica-Bold").fontSize(8).fillColor(palette.muted);
      headers.forEach((h, i) => doc.text(h, colX[i]!, y, { width: (colX[i + 1] ?? 535) - colX[i]! - 4, continued: i < headers.length - 1 }));
      y = doc.y + 6;
      doc.moveTo(60, y).lineTo(535, y).strokeColor(palette.border).lineWidth(0.2).stroke();
      y += 6;

      kpiTrends.forEach(kpi => {
        if (y + 16 > doc.page.height - 55) { doc.addPage(); y = 55; }
        const trendLabel =
          kpi.trend === "up" ? "Up" :
          kpi.trend === "down" ? "Down" :
          kpi.trend === "stable" ? "Stable" : "-";
        const changeLabel = kpi.change == null ? "-" : `${kpi.change >= 0 ? "+" : ""}${kpi.change}%`;
        const cols = [kpi.metric, kpi.value == null ? "-" : String(kpi.value), changeLabel, trendLabel];
        const trendColor = kpi.trend === "up" ? branding.primary : kpi.trend === "down" ? "#ef4444" : palette.muted;
        cols.forEach((v, i) => {
          const color = i === 3 ? trendColor : palette.text;
          doc.font("Helvetica").fontSize(8.5).fillColor(color)
            .text(v, colX[i]!, y, { width: (colX[i + 1] ?? 535) - colX[i]! - 4, continued: i < cols.length - 1, lineBreak: false });
        });
        y += 16;
      });
      y += 8;
    }

    if (report.summary) {
      section("PERFORMANCE SUMMARY");
      doc.font("Helvetica").fontSize(9).fillColor(palette.text).text(report.summary, 60, y, { width: PDF_W });
      y = doc.y + 12;
    }

    if (report.recommendations) {
      section("RECOMMENDATIONS");
      const recs = report.recommendations.split(/\n|\d+\.\s+/).map(r => r.trim()).filter(Boolean);
      recs.forEach((rec, i) => {
        if (y + 12 > doc.page.height - 55) { doc.addPage(); y = 55; }
        doc.font("Helvetica").fontSize(9).fillColor(palette.text).text(`${i + 1}. ${rec}`, 60, y, { width: PDF_W });
        y = doc.y + 6;
      });
    }

    stampFooters(doc, branding.footer, generated, palette);
  }, theme);

  const filename = branding.isWhiteLabel
    ? `${branding.filenamePrefix}-campaign-report.pdf`
    : `campaign-report-${reportId}.pdf`;

  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.send(buffer);
});

router.post("/projects/:id/reports", requireActiveSubscription, async (req, res): Promise<void> => {
  const params = GenerateReportParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  const parsed = GenerateReportBody.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; }

  let reportLanguage: Awaited<ReturnType<typeof resolveEffectiveOutputLanguage>>;
  try {
    reportLanguage = await resolveEffectiveOutputLanguage(
      typeof (req.body as { targetLocale?: unknown })?.targetLocale === "string"
        ? (req.body as { targetLocale: string }).targetLocale
        : undefined,
      params.data.id,
    );
  } catch (err) {
    if (sendCustomerFacingAiError(res, err)) return;
    throw err;
  }

  const projectId = params.data.id;
  const type = parsed.data.type;
  const period = parsed.data.period ?? "monthly";

  // Establish whether meaningful, verified campaign data exists BEFORE consuming
  // the report allowance - empty/failed reports must not burn a customer's quota.
  const campaigns = await db.select().from(campaignsTable).where(eq(campaignsTable.projectId, projectId));

  // Only verified (provider-synced) campaigns with real metrics count as data.
  if (!hasVerifiedData(campaigns as CampaignMetricRow[])) {
    res.json({
      noData: true,
      message: "No verified campaign performance data is available for this project yet.",
      recommendations:
        "Connect and sync an advertising or analytics provider (Google Ads, Meta, LinkedIn) and import your campaign metrics, then generate the report again. This won't count toward your monthly report allowance until measurable data exists.",
    });
    return;
  }

  const quota = await consumeQuota(projectId, "campaign_reports", 1);
  if (!quota.allowed) { res.status(403).json({ error: quota.message }); return; }

  // Populate KPIs only from verified campaign metrics (never fabricated).
  // Aggregate portfolio ROAS as total revenue / total spend (never max/avg).
  const totals = aggregateCampaignMetrics(campaigns as CampaignMetricRow[]);
  const ctr = totals.impressions > 0 ? (totals.clicks / totals.impressions) * 100 : 0;

  const kpiTrends: Array<{ metric: string; value: number | null; change: number | null; trend: "up" | "down" | "stable" | "unavailable" }> = [
    { metric: "Impressions", value: totals.impressions, change: null, trend: "unavailable" as const },
    { metric: "Clicks", value: totals.clicks, change: null, trend: "unavailable" as const },
    { metric: "Conversions", value: totals.conversions, change: null, trend: "unavailable" as const },
    { metric: "Ad Spend", value: Math.round(totals.spend * 100) / 100, change: null, trend: "unavailable" as const },
    { metric: "CTR", value: Math.round(ctr * 100) / 100, change: null, trend: "unavailable" as const },
    { metric: "ROAS", value: totals.roas, change: null, trend: "unavailable" as const },
  ].filter((k) => (k.metric === "ROAS" ? totals.spend > 0 : (k.value ?? 0) > 0));

  const seoSnapshot = await loadSeoAnalytics(projectId).catch(() => null);
  const seoBlock = seoSnapshot ? describeSeoIntelligence(seoSnapshot) : "SEO intelligence unavailable.";
  if (seoSnapshot) {
    if (seoSnapshot.content.blogPosts.total > 0) {
      kpiTrends.push({ metric: "SEO Blog Posts", value: seoSnapshot.content.blogPosts.total, change: null, trend: "unavailable" as const });
    }
    if (seoSnapshot.keywords.total > 0) {
      kpiTrends.push({ metric: "Target Keywords", value: seoSnapshot.keywords.total, change: null, trend: "unavailable" as const });
    }
  }
  const seoLine = seoSnapshot
    ? ` SEO: ${seoSnapshot.keywords.total} target keywords, ${seoSnapshot.content.blogPosts.total} blog posts, ${seoSnapshot.content.metaTagPages} meta-tag pages, ${seoSnapshot.content.schemaBlocks} schema blocks; external search metrics unavailable (Search Console not connected).`
    : "";
  const metricBlock = kpiTrends.map((k) => `${k.metric}: ${k.value}`).join(", ");

  const ctx = await getGroundingContext(projectId);
  let summary = `${type.charAt(0).toUpperCase() + type.slice(1)} performance report for the ${period} period. Measured results: ${metricBlock || "limited verified data"}.${seoLine}`;
  let recommendations = "Review the measured metrics above and connect additional data sources to deepen this report.";

  if (ctx) {
    try {
      const insights = await generateJson<{ summary: string; recommendations: string }>({
        projectId,
        locale:
          typeof (req.body as { targetLocale?: unknown })?.targetLocale === "string"
            ? (req.body as { targetLocale: string }).targetLocale
            : undefined,
        label: "campaign-performance-report",
        system:
          "You are a marketing performance analyst. Write a report summary and recommendations that are " +
          "specific to the business described AND to the verified metrics supplied - not generic platitudes. " +
          "Never invent traffic, revenue, leads, ROAS, engagement or growth beyond the numbers given. " +
          "Respond with ONLY a single JSON object, no prose.",
        prompt: `${renderGroundingBlock(ctx)}

This is a ${type} performance report for the ${period} period. Verified campaign metrics (totals across ${campaigns.length} campaign(s)):
${metricBlock || "No metrics supplied"}

SEO intelligence (stored project records only - never invent external search data):
${seoBlock}

Report these measured numbers honestly. Do not claim positive growth or change the data does not show. Include the SEO findings where relevant (keywords, blog posts, pages, watchdog).
Return JSON:
{
  "summary": "2-4 sentence narrative summary grounded in the measured metrics and this business",
  "recommendations": "3-5 numbered, specific, actionable recommendations tied to the measured metrics"
}`,
      });
      summary = insights.summary;
      recommendations = insights.recommendations;
    } catch (err) {
      req.log.error({ err }, "Report insight generation failed");
      if (isCustomerFacingAiError(err)) {
        await releaseQuota(projectId, "campaign_reports", 1);
        if (sendCustomerFacingAiError(res, err)) return;
      }
      // An English fallback is never acceptable for a non-English report.
      if (reportLanguage !== "en") {
        await releaseQuota(projectId, "campaign_reports", 1);
        sendCustomerFacingAiError(res, new OutputLanguageMismatchError(reportLanguage, "fallback-english"));
        return;
      }
    }
  }

  if (!ctx && reportLanguage !== "en") {
    await releaseQuota(projectId, "campaign_reports", 1);
    sendCustomerFacingAiError(res, new OutputLanguageMismatchError(reportLanguage, "missing-grounding"));
    return;
  }

  const [report] = await db.insert(reportsTable).values({
    projectId,
    type,
    period,
    status: "complete",
    summary,
    kpiTrends: JSON.stringify(kpiTrends),
    recommendations,
  }).returning();

  await db.insert(activityTable).values({
    projectId,
    type: "report",
    description: `Generated ${type} report for ${period}`,
  });

  res.json({ ...report, createdAt: report.createdAt.toISOString() });
});

// AI Agent
type AgentActionIntent = "competitors" | "social_posts" | "emails" | "videos" | "ads";
type AgentIntent = "chat" | AgentActionIntent;

const ACTION_FEATURES: Record<AgentActionIntent, PlanFeature> = {
  competitors: "competitors",
  social_posts: "social_posts",
  emails: "email_campaigns",
  videos: "video_blueprints",
  ads: "ads",
};

interface AgentClassification {
  intent: AgentIntent;
  responseMessage: string;
  quotaAmount: number;
  socialParams?: { platforms: string[]; perPlatform: number };
  emailParams?: { type: string };
  videoParams?: { count: number; type?: string };
  adParams?: { platform: string; count: number };
}

const AGENT_FALLBACKS: Record<string, { trouble: string; issue: string; needAnalysis: string }> = {
  en: {
    trouble: "I had trouble processing that - could you try rephrasing?",
    issue: "I ran into an issue generating that just now - mind trying again in a moment?",
    needAnalysis: "I'd love to build that, but I need to understand your business first. Run a business analysis and I'll be able to generate content grounded in your real products, audience, and positioning.",
  },
  "es-MX": {
    trouble: "Tuve un problema al procesar eso. ¿Puedes intentar reformularlo?",
    issue: "Tuve un problema al generar eso. ¿Podrías intentarlo de nuevo en un momento?",
    needAnalysis: "Me encantaría crear eso, pero primero necesito entender tu negocio. Ejecuta el análisis de negocio y podré generar contenido basado en tus productos, audiencia y posicionamiento reales.",
  },
  "de-DE": {
    trouble: "Beim Verarbeiten ist ein Problem aufgetreten. Könnten Sie es bitte anders formulieren?",
    issue: "Beim Erstellen ist gerade ein Problem aufgetreten. Bitte versuchen Sie es gleich noch einmal.",
    needAnalysis: "Das würde ich gern erstellen, aber zuerst muss ich Ihr Unternehmen verstehen. Führen Sie die Unternehmensanalyse aus, dann kann ich Inhalte auf Basis Ihrer echten Produkte, Zielgruppe und Positionierung erstellen.",
  },
  "fr-FR": {
    trouble: "J'ai rencontré un problème en traitant votre demande. Pourriez-vous la reformuler ?",
    issue: "Je n'ai pas pu générer cela pour le moment. Merci de réessayer dans un instant.",
    needAnalysis: "J'aimerais beaucoup créer cela, mais je dois d'abord comprendre votre entreprise. Lancez l'analyse de votre entreprise et je pourrai générer du contenu fondé sur vos vrais produits, votre audience et votre positionnement.",
  },
  "pt-BR": {
    trouble: "Tive um problema ao processar isso. Pode tentar reformular?",
    issue: "Tive um problema ao gerar isso agora. Pode tentar novamente em instantes?",
    needAnalysis: "Adoraria criar isso, mas primeiro preciso entender o seu negócio. Faça a análise do negócio e poderei gerar conteúdo com base nos seus produtos, público e posicionamento reais.",
  },
};
function agentFallback(lang: string) {
  return AGENT_FALLBACKS[lang] ?? AGENT_FALLBACKS.en;
}

async function classifyAgentIntent(
  userMessage: string,
  ctx: GroundingContext | null,
  history: (typeof agentMessagesTable.$inferSelect)[],
  req: import("express").Request,
): Promise<AgentClassification> {
  const historyBlock = history
    .slice(0, -1)
    .map(m => `${m.role}: ${m.content}`)
    .join("\n") || "(no prior messages)";

  const contextBlock = ctx
    ? renderGroundingBlock(ctx)
    : "No business analysis has been run yet for this project - you do not have business context.";

  try {
    const result = await generateJsonFast<AgentClassification>({
      projectId: ctx?.project.id ?? null,
      locale:
        typeof (req.body as { targetLocale?: unknown })?.targetLocale === "string"
          ? (req.body as { targetLocale: string }).targetLocale
          : undefined,
      label: "forge-agent-chat",
      system:
        "You are Forge, the AI marketing assistant inside GrowthForge AI, a marketing OS that turns a business " +
        "website into a full AI marketing department. You chat naturally with the user AND can trigger content " +
        "generation actions. Classify the user's latest message into exactly one intent and respond as Forge " +
        "would - friendly, concise, action-oriented. If the message is casual conversation, a question, or " +
        "doesn't clearly request one of the actions below, use intent 'chat' and just answer/chat normally. " +
        "Respond with ONLY a single JSON object, no prose.",
      prompt: `Business context:
${contextBlock}

Recent conversation:
${historyBlock}

Latest user message: "${userMessage}"

Available actions (only choose one of these if the user is clearly asking for it, otherwise use "chat"):
- "competitors": discover/analyze competitors
- "social_posts": write social media post(s) - infer platforms (linkedin/instagram/tiktok/x/facebook, default linkedin if unspecified) and how many per platform (default 2, cap 10)
- "emails": write an email campaign - infer type (welcome/sales/nurture/reactivation, default welcome)
- "videos": write video blueprint(s)/script(s) - infer count (default 3, cap 9) and type (promo/product/social, optional)
- "ads": write ad creative(s) - infer platform (Meta/Google/LinkedIn/TikTok, default Meta) and count (default 3, cap 6)

Return JSON:
{
  "intent": "chat" | "competitors" | "social_posts" | "emails" | "videos" | "ads",
  "responseMessage": "Forge's reply to the user. If intent is an action, WRITE THIS AS IF THE ACTION ALREADY SUCCEEDED (e.g. 'Done! I've written 6 LinkedIn posts...') - describe what was created and where to find it in the app (Social Media Hub / Email Marketing / Video Studio / Competitor Intelligence / Ad Creative Engine). If intent is 'chat', just write Forge's natural reply.",
  "quotaAmount": integer (only meaningful if intent is an action: for social_posts this is platforms.length * perPlatform total posts; for competitors/emails/videos/ads this is 1),
  "socialParams": { "platforms": ["linkedin"], "perPlatform": 2 },
  "emailParams": { "type": "welcome" },
  "videoParams": { "count": 3, "type": null },
  "adParams": { "platform": "Meta", "count": 3 }
}
Only include the params object relevant to the chosen intent; you may omit or null the others.`,
    });
    return result;
  } catch (err) {
    req.log.error({ err }, "Agent intent classification failed");
    if (isCustomerFacingAiError(err)) throw err;
    const lang = await resolveEffectiveOutputLanguage(
      typeof (req.body as { targetLocale?: unknown })?.targetLocale === "string"
        ? (req.body as { targetLocale: string }).targetLocale
        : undefined,
      ctx?.project.id,
    ).catch(() => "en" as const);
    const fallback = agentFallback(lang);
    return {
      intent: "chat",
      responseMessage: fallback.trouble,
      quotaAmount: 1,
    };
  }
}

async function performAgentAction(
  classification: AgentClassification,
  ctx: GroundingContext,
  projectId: number,
  req: import("express").Request,
): Promise<{ actionType: string; actionResult: string }> {
  switch (classification.intent) {
    case "competitors": {
      const results = await generateCompetitors(ctx);
      const inserted = await db.insert(competitorsTable).values(results.map(c => ({ ...c, projectId }))).returning();
      await db.insert(activityTable).values({ projectId, type: "competitors", description: `Forge discovered ${inserted.length} competitors in your market` });
      return { actionType: "discover_competitors", actionResult: `${inserted.length} competitors saved to Competitor Intelligence` };
    }
    case "social_posts": {
      const platforms = classification.socialParams?.platforms?.length ? classification.socialParams.platforms : ["linkedin"];
      const perPlatform = Math.min(classification.socialParams?.perPlatform ?? 2, 10);
      const results = await generateSocialPosts(ctx, { platforms, perPlatform });
      const inserted = await db.insert(socialPostsTable).values(
        results.map(p => ({ projectId, status: "draft" as const, platform: p.platform, caption: p.caption, hashtags: p.hashtags, cta: p.cta })),
      ).returning();
      await db.insert(activityTable).values({ projectId, type: "social", description: `Forge created ${inserted.length} social posts` });
      return { actionType: "generate_social", actionResult: `${inserted.length} posts saved to Social Media Hub` };
    }
    case "emails": {
      const type = classification.emailParams?.type ?? "welcome";
      const result = await generateEmailCampaign(ctx, { type });
      const [inserted] = await db.insert(emailCampaignsTable).values({
        projectId,
        type,
        status: "draft",
        ...result,
      }).returning();
      await db.insert(activityTable).values({ projectId, type: "email", description: `Forge generated a ${type} email campaign` });
      return { actionType: "generate_emails", actionResult: `Email campaign saved to Email Marketing (id ${inserted.id})` };
    }
    case "videos": {
      const requested = Math.min(classification.videoParams?.count ?? 3, 9);
      const count = ctx.project.plan === "trial" ? Math.min(requested, TRIAL_MAX_VIDEO_BATCH) : requested;
      const results = await generateVideoBlueprints(ctx, { count, type: classification.videoParams?.type ?? undefined });
      const campaignLanguage = await resolveProjectOutputLanguage(projectId);
      const inserted = await db.insert(videosTable).values(results.map(t => ({ ...t, projectId, outputLanguage: campaignLanguage, status: "complete" as const }))).returning();
      await db.insert(activityTable).values({ projectId, type: "videos", description: `Forge generated ${inserted.length} marketing videos` });
      return { actionType: "generate_videos", actionResult: `${inserted.length} videos saved to Video Studio` };
    }
    case "ads": {
      const platform = classification.adParams?.platform ?? "Meta";
      const count = Math.min(classification.adParams?.count ?? 3, 6);
      const results = await generateAdCreatives(ctx, { platform, count });
      const inserted = await db.insert(adCreativesTable).values(results.map(a => ({ ...a, projectId, platform, status: "active" as const }))).returning();
      await db.insert(activityTable).values({ projectId, type: "ads", description: `Forge built ${inserted.length} ${platform} ad creatives` });
      return { actionType: "create_campaign", actionResult: `${inserted.length} ${platform} ads saved to Ad Creative Engine` };
    }
    default:
      throw new Error(`performAgentAction called with non-action intent: ${classification.intent}`);
  }
}

router.post("/projects/:id/agent/chat", requireActiveSubscription, async (req, res): Promise<void> => {
  const params = AgentChatParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  const parsed = AgentChatBody.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; }

  const projectId = params.data.id;
  const userMessage = parsed.data.message;
  const rawAgentLanguage =
    typeof (req.body as { targetLocale?: unknown })?.targetLocale === "string"
      ? (req.body as { targetLocale: string }).targetLocale
      : undefined;
  let agentLanguage: Awaited<ReturnType<typeof resolveEffectiveOutputLanguage>>;
  try {
    agentLanguage = await resolveEffectiveOutputLanguage(rawAgentLanguage, projectId);
  } catch (err) {
    if (sendCustomerFacingAiError(res, err)) return;
    throw err;
  }
  const agentFb = agentFallback(agentLanguage);

  const quota = await consumeQuota(projectId, "agent_messages", 1);
  if (!quota.allowed) {
    res.status(403).json({ error: quota.message });
    return;
  }
  // One idempotent handle for the message reservation: released if intent
  // classification fails (no answer was produced) and reused by the delegated
  // action failure path below, so a single failure can never refund twice.
  const refundAgentMessage = createQuotaRefund(projectId, "agent_messages", 1);

  await db.insert(agentMessagesTable).values({ projectId, role: "user", content: userMessage });

  const ctx = await getGroundingContext(projectId);
  const history = await db
    .select()
    .from(agentMessagesTable)
    .where(eq(agentMessagesTable.projectId, projectId))
    .orderBy(desc(agentMessagesTable.createdAt))
    .limit(10);

  let responseContent = "";
  let actionType: string | null = null;
  let actionResult: string | null = null;

  let classification: AgentClassification;
  try {
    classification = await classifyAgentIntent(userMessage, ctx, history.reverse(), req);
  } catch (err) {
    req.log.error({ err }, "Agent intent classification failed");
    await refundAgentMessage().catch((relErr) => req.log.error({ err: relErr }, "Failed to refund Forge AI message quota"));
    if (sendCustomerFacingAiError(res, err)) return;
    throw err;
  }

  if (classification.intent !== "chat" && !ctx) {
    responseContent = agentFb.needAnalysis;
  } else if (classification.intent === "chat") {
    responseContent = classification.responseMessage;
  } else {
    // Every action intent consumes its own feature quota on top of the flat agent_messages
    // cap, closing off unlimited generation via chat once the message cap alone is spent.
    const feature = ACTION_FEATURES[classification.intent];
    // Forge must never bypass plan restrictions: never spend more action units
    // than remain (trial allowances are 0 for excluded features), and release
    // the reservation if the delegated generation fails.
    const remaining = await getQuotaRemaining(projectId, feature);
    const actionUnits = Math.min(classification.quotaAmount, remaining);
    if (actionUnits <= 0) {
      const denied = await consumeQuota(projectId, feature, 1);
      responseContent = `I can do that, but ${denied.allowed ? "that feature is not included in your current plan. Upgrade to unlock it." : denied.message}`;
    } else {
      const actionQuota = await consumeQuota(projectId, feature, actionUnits);
      if (!actionQuota.allowed) {
        responseContent = `I can do that, but ${actionQuota.message}`;
      } else {
        try {
          const outcome = await performAgentAction(classification, ctx as GroundingContext, projectId, req);
          actionType = outcome.actionType;
          actionResult = outcome.actionResult;
          responseContent = classification.responseMessage;
        } catch (err) {
          await releaseQuota(projectId, feature, actionUnits);
          req.log.error({ err }, "Agent action generation failed");
          if (isCustomerFacingAiError(err)) {
            await refundAgentMessage().catch(() => {});
            if (sendCustomerFacingAiError(res, err)) return;
          }
          const lang = await resolveEffectiveOutputLanguage(
            typeof (req.body as { targetLocale?: unknown })?.targetLocale === "string"
              ? (req.body as { targetLocale: string }).targetLocale
              : undefined,
            projectId,
          ).catch(() => "en" as const);
          responseContent = agentFallback(lang).issue;
        }
      }
    }
  }

  const [savedResponse] = await db.insert(agentMessagesTable).values({
    projectId,
    role: "assistant",
    content: responseContent,
    actionType,
    actionResult,
  }).returning();

  if (actionType) {
    await db.insert(activityTable).values({
      projectId,
      type: "agent",
      description: `Forge: ${actionResult}`,
    });
  }

  res.json({ ...savedResponse, createdAt: savedResponse.createdAt.toISOString() });
});

router.get("/projects/:id/agent/history", async (req, res): Promise<void> => {
  const params = GetAgentHistoryParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  const messages = await db.select().from(agentMessagesTable).where(eq(agentMessagesTable.projectId, params.data.id)).orderBy(agentMessagesTable.createdAt);
  res.json(messages.map(m => ({ ...m, createdAt: m.createdAt.toISOString() })));
});

// AI Campaign Builder - generates coordinated multi-channel content from a single goal + theme
// Plan gate: Get-Going+ only. Quota: counts against social_posts, email_campaigns, and ads.
router.post("/projects/:id/campaigns/build", requireActiveSubscription, async (req, res): Promise<void> => {
  const params = ListCampaignsParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }

  const projectId = params.data.id;

  if (!req.isPlatformOwner && !meetsMinPlan(req.project?.plan ?? "trial", "get-going")) {
    res.status(403).json({ error: "AI Campaign Builder is available on the Get-Going plan and higher. Upgrade to unlock this feature." });
    return;
  }

  const { goal, theme, channels, operationKey: clientOpKey } = req.body as { goal?: unknown; theme?: unknown; channels?: unknown; operationKey?: unknown };
  if (typeof goal !== "string" || !goal.trim()) { res.status(400).json({ error: "goal is required" }); return; }
  if (typeof theme !== "string" || !theme.trim()) { res.status(400).json({ error: "theme is required" }); return; }
  if (!Array.isArray(channels) || channels.length === 0) { res.status(400).json({ error: "at least one channel is required" }); return; }

  const validChannels = ["social", "email", "ads"] as const;
  const requestedChannels = (channels as unknown[]).filter(
    (c): c is (typeof validChannels)[number] => validChannels.includes(c as (typeof validChannels)[number]),
  );
  if (requestedChannels.length === 0) { res.status(400).json({ error: "channels must include 'social', 'email', or 'ads'" }); return; }

  const ctx = await getGroundingContext(projectId);
  if (!ctx) {
    res.status(409).json({ error: "Complete your business analysis before building a campaign." });
    return;
  }

  const campaignPrompt = `Campaign goal: ${goal.trim()}. Campaign theme: "${theme.trim()}". Generate content that is part of this coordinated campaign - all pieces should feel unified with a consistent message and brand voice.`;

  const SOCIAL_COUNT = 4;
  const EMAIL_COUNT = 1;
  const ADS_COUNT = 3;

  const selected = {
    social: requestedChannels.includes("social"),
    email: requestedChannels.includes("email"),
    ads: requestedChannels.includes("ads"),
  };

  const consumption = [
    selected.social ? { feature: "social_posts" as const, label: "Social Posts", amount: SOCIAL_COUNT } : null,
    selected.email ? { feature: "email_campaigns" as const, label: "Email Campaigns", amount: EMAIL_COUNT } : null,
    selected.ads ? { feature: "ads" as const, label: "Ad Creatives", amount: ADS_COUNT } : null,
  ].filter((x): x is { feature: "social_posts" | "email_campaigns" | "ads"; label: string; amount: number } => x !== null);

  // Preview mode: report what WILL be consumed without reserving or generating.
  if ((req.body as Record<string, unknown>)?.preview === true) {
    const remaining: Record<string, number> = {};
    for (const item of consumption) {
      remaining[item.feature] = await getQuotaRemaining(projectId, item.feature);
    }
    res.json({ consumption, remaining });
    return;
  }

  // Transactional multi-channel reservation: consume all selected channels in a
  // single atomic, operation-idempotent transaction - a partial failure can never
  // leave partially-consumed quota, and a retry never double-consumes.
  // Stable operation identifier: a client-supplied key is scoped to the
  // authenticated owner so the same logical retry is idempotent across requests.
  const ownerId = req.project!.ownerId!;
  const contentHash = hashRequestContent({
    goal: goal.trim(),
    theme: theme.trim(),
    channels: requestedChannels,
  });
  const clientKey = typeof clientOpKey === "string" && clientOpKey.trim() ? clientOpKey.trim() : "";
  const operationKey = clientKey
    ? `u:${ownerId}:p:${projectId}:k:campaign-build:op:${clientKey}`
    : buildTrialOperationKey({ userId: ownerId, projectId, kind: "campaign-build", contentHash });
  const reservation = await reserveCampaignQuota({
    operationKey,
    userId: ownerId,
    plan: req.project!.plan ?? "trial",
    projectId,
    items: consumption.map((c) => ({ feature: c.feature, amount: c.amount })),
    contentHash,
  });
  if (!reservation.ok) {
    res.status(reservation.conflict ? 409 : 403).json({ error: reservation.message });
    return;
  }
  if (reservation.replay && reservation.status === "reserved") {
    res.status(409).json({ error: "This campaign build is already in progress." });
    return;
  }
  if (reservation.replay && reservation.status === "finalized" && reservation.result?.campaignId) {
    const ids = reservation.result;
    const [existingCampaign] = await db.select().from(campaignsTable).where(eq(campaignsTable.id, ids.campaignId));
    if (existingCampaign && existingCampaign.projectId === projectId) {
      const [socialPosts, emails, ads] = await Promise.all([
        ids.socialIds.length ? db.select().from(socialPostsTable).where(inArray(socialPostsTable.id, ids.socialIds)) : Promise.resolve([]),
        ids.emailIds.length ? db.select().from(emailCampaignsTable).where(inArray(emailCampaignsTable.id, ids.emailIds)) : Promise.resolve([]),
        ids.adIds.length ? db.select().from(adCreativesTable).where(inArray(adCreativesTable.id, ids.adIds)) : Promise.resolve([]),
      ]);
      res.json({
        campaign: { ...existingCampaign, createdAt: existingCampaign.createdAt.toISOString(), updatedAt: existingCampaign.updatedAt.toISOString() },
        socialPosts: socialPosts.map(p => ({ ...p, scheduledAt: p.scheduledAt?.toISOString() ?? null, publishedAt: p.publishedAt?.toISOString() ?? null, createdAt: p.createdAt.toISOString() })),
        emails: emails.map(e => ({ ...e, sentAt: e.sentAt?.toISOString() ?? null, createdAt: e.createdAt.toISOString() })),
        ads: ads.map(a => ({ ...a, createdAt: a.createdAt.toISOString() })),
        replay: true,
      });
      return;
    }
  }

  await heartbeatCampaignReservation(operationKey);

  type CampaignRow = typeof campaignsTable.$inferSelect;
  type SocialRow = typeof socialPostsTable.$inferSelect;
  type EmailRow = typeof emailCampaignsTable.$inferSelect;
  type AdRow = typeof adCreativesTable.$inferSelect;
  let campaign: CampaignRow | undefined;
  let socialPosts: SocialRow[] = [];
  let emails: EmailRow[] = [];
  let ads: AdRow[] = [];

  const heartbeat = setInterval(() => { void heartbeatCampaignReservation(operationKey); }, 15_000);
  heartbeat.unref?.();
  try {
    const [socialResults, emailResult, adsResult] = await Promise.all([
      requestedChannels.includes("social")
        ? generateSocialPosts(ctx, { platforms: ["facebook", "instagram"], perPlatform: 2, prompt: campaignPrompt, operationKey: `${operationKey}:social` })
        : Promise.resolve(null),
      requestedChannels.includes("email")
        ? generateEmailCampaign(ctx, { type: "sales", prompt: campaignPrompt, operationKey: `${operationKey}:email` })
        : Promise.resolve(null),
      requestedChannels.includes("ads")
        ? generateAdCreatives(ctx, { platform: "meta", count: ADS_COUNT, prompt: campaignPrompt, operationKey: `${operationKey}:ads` })
        : Promise.resolve(null),
    ]);

    const persisted = await db.transaction(async (tx) => {
      const [c] = await tx.insert(campaignsTable).values({
        projectId,
        name: theme.trim(),
        platform: "multi",
        status: "draft",
        source: "ai_builder",
        autonomousOptimization: false,
      }).returning();

      const sp = socialResults
        ? await tx.insert(socialPostsTable).values(
            socialResults.map(p => ({ projectId, platform: p.platform, caption: p.caption, hashtags: p.hashtags, cta: p.cta, status: "draft" as const })),
          ).returning()
        : [];

      const em = emailResult
        ? await tx.insert(emailCampaignsTable).values({
            projectId,
            type: "sales",
            subject: emailResult.subject,
            body: emailResult.body,
            previewText: emailResult.previewText,
            status: "draft",
          }).returning()
        : [];

      const ad = adsResult
        ? await tx.insert(adCreativesTable).values(
            adsResult.map(a => ({ projectId, platform: "meta", headline: a.headline, description: a.description, cta: a.cta, type: a.type, status: "draft" as const })),
          ).returning()
        : [];

      await tx.insert(activityTable).values({
        projectId,
        type: "campaign",
        description: `Built AI campaign: "${theme.trim().slice(0, 60)}"`,
      });

      const result: CampaignDeliverableIds = {
        campaignId: c.id,
        socialIds: sp.map((r) => r.id),
        emailIds: em.map((r) => r.id),
        adIds: ad.map((r) => r.id),
      };
      const finalized = await tx
        .update(campaignReservationsTable)
        .set({ status: "finalized", finalizedAt: new Date(), updatedAt: new Date(), resultJson: result })
        .where(and(
          eq(campaignReservationsTable.operationKey, operationKey),
          eq(campaignReservationsTable.status, "reserved"),
        ))
        .returning({ id: campaignReservationsTable.id });
      if (finalized.length === 0) {
        throw new Error("Campaign reservation was no longer reserved; deliverables were not committed.");
      }

      return { campaign: c, socialPosts: sp, emails: em, ads: ad };
    });

    campaign = persisted.campaign;
    socialPosts = persisted.socialPosts;
    emails = persisted.emails;
    ads = persisted.ads;
  } catch (err) {
    await releaseCampaignReservation(operationKey).catch(() => {});
    req.log.error({ err, projectId }, "Campaign Builder: generation/persistence failed");
    if (sendCustomerFacingAiError(res, err)) return;
    res.status(500).json({ error: "Campaign build failed. Your allowances were not consumed." });
    return;
  } finally {
    clearInterval(heartbeat);
  }

  if (!campaign) {
    res.status(500).json({ error: "Campaign build failed. Your allowances were not consumed." });
    return;
  }

  res.json({
    campaign: { ...campaign, createdAt: campaign.createdAt.toISOString(), updatedAt: campaign.updatedAt.toISOString() },
    socialPosts: socialPosts.map(p => ({ ...p, scheduledAt: p.scheduledAt?.toISOString() ?? null, publishedAt: p.publishedAt?.toISOString() ?? null, createdAt: p.createdAt.toISOString() })),
    emails: emails.map(e => ({ ...e, sentAt: e.sentAt?.toISOString() ?? null, createdAt: e.createdAt.toISOString() })),
    ads: ads.map(a => ({ ...a, createdAt: a.createdAt.toISOString() })),
  });
});

export default router;
