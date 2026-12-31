import { eq } from "drizzle-orm";
import { db } from "@workspace/db";
import {
  seoStrategiesTable,
  seoBlogPostsTable,
  seoMetaTagsTable,
  seoSchemaMarkupTable,
  seoSitemapTable,
  seoWatchdogTable,
  seoComparisonPagesTable,
} from "@workspace/db";

/**
 * SEO analytics: everything shown here is derived from records this platform
 * actually stores for the project (strategy, blog posts, meta tags, schema,
 * sitemap, watchdog, comparison pages). External search performance (Google
 * Search Console impressions/clicks/CTR/position) has no connected data source
 * yet and is reported as *unavailable* - never as zero.
 */

export interface SeoProvenance {
  source: string;
  scope: string;
  /** True when the value is observed from stored records. */
  verified: boolean;
  available: boolean;
  note?: string;
}

export interface SeoKeywordRow {
  keyword: string;
  intent: string;
  difficulty: string;
  opportunity: string;
}

export interface SeoAnalyticsInput {
  strategy: { status: string; strategy: unknown; updatedAt: Date | null } | null;
  blogPosts: Array<{ status: string; wordCount: number | null; keyword: string | null; createdAt: Date }>;
  metaTagPageCount: number;
  schemaBlockCount: number;
  sitemapPageCount: number | null;
  watchdog: { weekOf: string; headline: string; actions: unknown } | null;
  comparisonPageCount: number;
}

export interface SeoAnalyticsSnapshot {
  keywords: {
    total: number;
    items: SeoKeywordRow[];
    coveredByBlogPosts: number;
  };
  content: {
    blogPosts: {
      total: number;
      byStatus: Record<string, number>;
      published: number;
      totalWords: number;
      averageWords: number;
    };
    metaTagPages: number;
    schemaBlocks: number;
    sitemapPages: number | null;
    comparisonPages: number;
  };
  watchdog: {
    available: boolean;
    weekOf: string | null;
    headline: string | null;
    actionCount: number;
  };
  externalSearch: {
    available: boolean;
    reason: "not_connected";
    metrics: null;
    note: string;
  };
  provenance: Record<string, SeoProvenance>;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** Pull keyword opportunities out of the stored SEO strategy JSON. */
export function extractStrategyKeywords(strategy: unknown): SeoKeywordRow[] {
  const root = asRecord(strategy);
  const traditional = asRecord(root?.traditionalSeo);
  const raw = traditional?.keywordOpportunities;
  if (!Array.isArray(raw)) return [];
  const out: SeoKeywordRow[] = [];
  for (const item of raw) {
    const r = asRecord(item);
    const keyword = typeof r?.keyword === "string" ? r.keyword.trim() : "";
    if (!keyword) continue;
    out.push({
      keyword,
      intent: typeof r?.intent === "string" ? r.intent : "unknown",
      difficulty: typeof r?.difficulty === "string" ? r.difficulty : "unknown",
      opportunity: typeof r?.opportunity === "string" ? r.opportunity : "",
    });
  }
  return out;
}

const PUBLISHED_STATUSES = new Set(["published", "complete"]);

export function buildSeoAnalyticsSnapshot(input: SeoAnalyticsInput): SeoAnalyticsSnapshot {
  const keywords = input.strategy?.status === "complete"
    ? extractStrategyKeywords(input.strategy.strategy)
    : [];

  const byStatus: Record<string, number> = {};
  let totalWords = 0;
  let published = 0;
  const blogKeywords = new Set<string>();
  for (const post of input.blogPosts) {
    const status = (post.status || "unknown").toLowerCase();
    byStatus[status] = (byStatus[status] ?? 0) + 1;
    if (PUBLISHED_STATUSES.has(status)) published += 1;
    totalWords += Math.max(0, Number(post.wordCount ?? 0));
    if (post.keyword) blogKeywords.add(post.keyword.trim().toLowerCase());
  }
  const totalPosts = input.blogPosts.length;
  const coveredByBlogPosts = keywords.filter((k) => blogKeywords.has(k.keyword.trim().toLowerCase())).length;

  const watchdogActions = Array.isArray(input.watchdog?.actions) ? input.watchdog.actions.length : 0;

  return {
    keywords: { total: keywords.length, items: keywords, coveredByBlogPosts },
    content: {
      blogPosts: {
        total: totalPosts,
        byStatus,
        published,
        totalWords,
        averageWords: totalPosts > 0 ? Math.round(totalWords / totalPosts) : 0,
      },
      metaTagPages: input.metaTagPageCount,
      schemaBlocks: input.schemaBlockCount,
      sitemapPages: input.sitemapPageCount,
      comparisonPages: input.comparisonPageCount,
    },
    watchdog: {
      available: Boolean(input.watchdog),
      weekOf: input.watchdog?.weekOf ?? null,
      headline: input.watchdog?.headline ?? null,
      actionCount: watchdogActions,
    },
    externalSearch: {
      available: false,
      reason: "not_connected",
      metrics: null,
      note: "No Google Search Console (or other external search provider) is connected for this project, so search impressions, clicks, CTR and average position are unavailable - not zero.",
    },
    provenance: {
      keywords: {
        source: "seo_strategies.strategy (AI SEO plan)",
        scope: "current strategy",
        verified: false,
        available: keywords.length > 0,
        note: "AI-generated keyword opportunities (qualitative intent/difficulty estimates), not measured search volumes or rankings.",
      },
      blogPosts: {
        source: "seo_blog_posts",
        scope: "all time",
        verified: true,
        available: true,
        note: "Observed record counts. Publication status is the stored post status; external index status is not tracked.",
      },
      seoPages: {
        source: "seo_meta_tags / seo_schema_markup / seo_sitemaps / seo_comparison_pages",
        scope: "all time",
        verified: true,
        available: true,
      },
      watchdog: {
        source: "seo_watchdog",
        scope: "latest weekly review",
        verified: false,
        available: Boolean(input.watchdog),
        note: "AI coaching output - recommendations, not measured ranking data.",
      },
      externalSearch: {
        source: "none (Google Search Console not connected)",
        scope: "n/a",
        verified: false,
        available: false,
        note: "Search performance metrics are unavailable, not zero.",
      },
    },
  };
}

export async function loadSeoAnalytics(projectId: number): Promise<SeoAnalyticsSnapshot> {
  const [strategyRow, blogPosts, metaRows, schemaRows, sitemapRows, watchdogRows, comparisonRows] = await Promise.all([
    db.select().from(seoStrategiesTable).where(eq(seoStrategiesTable.projectId, projectId)),
    db.select().from(seoBlogPostsTable).where(eq(seoBlogPostsTable.projectId, projectId)),
    db.select().from(seoMetaTagsTable).where(eq(seoMetaTagsTable.projectId, projectId)),
    db.select().from(seoSchemaMarkupTable).where(eq(seoSchemaMarkupTable.projectId, projectId)),
    db.select().from(seoSitemapTable).where(eq(seoSitemapTable.projectId, projectId)),
    db.select().from(seoWatchdogTable).where(eq(seoWatchdogTable.projectId, projectId)),
    db.select().from(seoComparisonPagesTable).where(eq(seoComparisonPagesTable.projectId, projectId)),
  ]);

  const strategy = strategyRow[0]
    ? { status: strategyRow[0].status, strategy: strategyRow[0].strategy, updatedAt: strategyRow[0].updatedAt }
    : null;
  const meta = metaRows[0];
  const metaPages = meta && Array.isArray(meta.pages) ? meta.pages.length : 0;
  const schema = schemaRows[0];
  const schemaBlocks = schema && Array.isArray(schema.schemas) ? schema.schemas.length : 0;
  const sitemap = sitemapRows[0];
  const watchdog = watchdogRows[0]
    ? { weekOf: watchdogRows[0].weekOf, headline: watchdogRows[0].headline, actions: watchdogRows[0].actions }
    : null;

  return buildSeoAnalyticsSnapshot({
    strategy,
    blogPosts: blogPosts.map((p) => ({
      status: p.status,
      wordCount: p.wordCount,
      keyword: p.keyword,
      createdAt: p.createdAt,
    })),
    metaTagPageCount: metaPages,
    schemaBlockCount: schemaBlocks,
    sitemapPageCount: sitemap ? sitemap.pageCount : null,
    watchdog,
    comparisonPageCount: comparisonRows.length,
  });
}

/** Compact, numeric-only text block used to ground AI reports. */
export function describeSeoIntelligence(snapshot: SeoAnalyticsSnapshot): string {
  const parts: string[] = [];
  parts.push(`SEO plan status: ${snapshot.keywords.total > 0 ? "generated" : "none"}`);
  if (snapshot.keywords.total > 0) {
    parts.push(
      `Target keywords from the SEO plan: ${snapshot.keywords.total} (${snapshot.keywords.coveredByBlogPosts} already covered by a generated blog post). Keyword list: ${
        snapshot.keywords.items.slice(0, 8).map((k) => k.keyword).join("; ") || "none"
      }`,
    );
  }
  parts.push(
    `SEO blog posts generated: ${snapshot.content.blogPosts.total} (${snapshot.content.blogPosts.published} complete, average ${snapshot.content.blogPosts.averageWords} words)`,
  );
  parts.push(
    `Meta tag pages configured: ${snapshot.content.metaTagPages}; schema markup blocks: ${snapshot.content.schemaBlocks}; sitemap pages: ${
      snapshot.content.sitemapPages == null ? "none" : snapshot.content.sitemapPages
    }; comparison pages: ${snapshot.content.comparisonPages}`,
  );
  if (snapshot.watchdog.available) {
    parts.push(`SEO Watchdog (week of ${snapshot.watchdog.weekOf}): "${snapshot.watchdog.headline}" with ${snapshot.watchdog.actionCount} actions`);
  } else {
    parts.push("SEO Watchdog: no weekly review generated yet");
  }
  parts.push(
    "External search performance: UNAVAILABLE (Google Search Console is not connected) - do not invent search impressions, clicks, CTR, positions or traffic.",
  );
  return parts.join("\n");
}