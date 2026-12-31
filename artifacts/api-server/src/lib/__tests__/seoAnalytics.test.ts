import { describe, it, expect } from "vitest";
import {
  buildSeoAnalyticsSnapshot,
  extractStrategyKeywords,
  describeSeoIntelligence,
  type SeoAnalyticsInput,
} from "../seoAnalytics.js";

const strategyJson = {
  overallScore: 72,
  traditionalSeo: {
    keywordOpportunities: [
      { keyword: "emergency plumber", intent: "transactional", difficulty: "low", opportunity: "High intent local search." },
      { keyword: "boiler repair london", intent: "transactional", difficulty: "medium", opportunity: "Local demand." },
    ],
  },
};

function baseInput(overrides: Partial<SeoAnalyticsInput> = {}): SeoAnalyticsInput {
  return {
    strategy: { status: "complete", strategy: strategyJson, updatedAt: new Date() },
    blogPosts: [
      { status: "complete", wordCount: 1200, keyword: "emergency plumber", createdAt: new Date() },
      { status: "complete", wordCount: 800, keyword: "other topic", createdAt: new Date() },
    ],
    metaTagPageCount: 3,
    schemaBlockCount: 2,
    sitemapPageCount: 12,
    watchdog: { weekOf: "2026-01-05", headline: "Fix your service page titles", actions: [{}, {}] },
    comparisonPageCount: 1,
    ...overrides,
  };
}

describe("seoAnalytics", () => {
  it("extracts keyword opportunities from a completed SEO strategy", () => {
    const rows = extractStrategyKeywords(strategyJson);
    expect(rows).toHaveLength(2);
    expect(rows[0].keyword).toBe("emergency plumber");
    expect(rows[0].intent).toBe("transactional");
  });

  it("returns no keywords for missing or non-complete strategies", () => {
    expect(extractStrategyKeywords(null)).toEqual([]);
    const snap = buildSeoAnalyticsSnapshot(baseInput({ strategy: { status: "failed", strategy: strategyJson, updatedAt: null } }));
    expect(snap.keywords.total).toBe(0);
  });

  it("counts blog posts, statuses, words and keyword coverage", () => {
    const snap = buildSeoAnalyticsSnapshot(baseInput());
    expect(snap.content.blogPosts.total).toBe(2);
    expect(snap.content.blogPosts.published).toBe(2);
    expect(snap.content.blogPosts.averageWords).toBe(1000);
    expect(snap.keywords.coveredByBlogPosts).toBe(1);
  });

  it("reports external search metrics as unavailable, never zero", () => {
    const snap = buildSeoAnalyticsSnapshot(baseInput());
    expect(snap.externalSearch.available).toBe(false);
    expect(snap.externalSearch.reason).toBe("not_connected");
    expect(snap.externalSearch.metrics).toBeNull();
    expect(snap.provenance.externalSearch.available).toBe(false);
    expect(snap.provenance.externalSearch.note).toMatch(/not zero/i);
  });

  it("marks AI-plan keywords as unverified and stored records as verified", () => {
    const snap = buildSeoAnalyticsSnapshot(baseInput());
    expect(snap.provenance.keywords.verified).toBe(false);
    expect(snap.provenance.blogPosts.verified).toBe(true);
    expect(snap.provenance.seoPages.verified).toBe(true);
  });

  it("carries page/asset counts through", () => {
    const snap = buildSeoAnalyticsSnapshot(baseInput());
    expect(snap.content.metaTagPages).toBe(3);
    expect(snap.content.schemaBlocks).toBe(2);
    expect(snap.content.sitemapPages).toBe(12);
    expect(snap.content.comparisonPages).toBe(1);
  });

  it("reports watchdog availability and action count", () => {
    const snap = buildSeoAnalyticsSnapshot(baseInput());
    expect(snap.watchdog.available).toBe(true);
    expect(snap.watchdog.actionCount).toBe(2);
    const none = buildSeoAnalyticsSnapshot(baseInput({ watchdog: null }));
    expect(none.watchdog.available).toBe(false);
    expect(none.watchdog.actionCount).toBe(0);
  });

  it("describes SEO intelligence for AI reports without inventing search data", () => {
    const text = describeSeoIntelligence(buildSeoAnalyticsSnapshot(baseInput()));
    expect(text).toContain("Target keywords from the SEO plan: 2");
    expect(text).toContain("SEO blog posts generated: 2");
    expect(text).toContain("UNAVAILABLE");
    expect(text).toContain("SEO Watchdog");
  });
});