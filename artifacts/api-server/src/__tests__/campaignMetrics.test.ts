import { describe, it, expect } from "vitest";
import { aggregateCampaignMetrics, hasVerifiedData, VERIFIED_SOURCES } from "../lib/campaignMetrics.js";

describe("aggregateCampaignMetrics", () => {
  it("computes aggregate ROAS = total revenue / total spend (not max ROAS)", () => {
    // 10x on $100 → $1,000 revenue; 1x on $900 → $900 revenue.
    // Portfolio ROAS = ($1,000 + $900) / ($100 + $900) = 1900 / 1000 = 1.9x.
    const rows = [
      { source: "google_ads", spent: 100, roas: 10 },
      { source: "google_ads", spent: 900, roas: 1 },
    ];
    const t = aggregateCampaignMetrics(rows);
    expect(t.spend).toBe(1000);
    expect(t.revenue).toBe(1900);
    expect(t.roas).toBe(1.9);
  });

  it("does NOT report best-performing campaign ROAS as portfolio ROAS", () => {
    // A naive Math.max would return 10; the correct aggregate is 1.9.
    const t = aggregateCampaignMetrics([
      { source: "meta", spent: 100, roas: 10 },
      { source: "meta", spent: 900, roas: 1 },
    ]);
    expect(t.roas).toBeLessThan(10);
    expect(t.roas).toBe(1.9);
  });

  it("excludes manual (unverified) metrics from aggregation", () => {
    const t = aggregateCampaignMetrics([
      { source: "manual", spent: 500, roas: 100 },
      { source: "google_ads", spent: 100, roas: 2 },
    ]);
    expect(t.spend).toBe(100);
    expect(t.revenue).toBe(200);
    expect(t.roas).toBe(2);
  });

  it("returns null ROAS when no verified revenue+spend exists", () => {
    const t = aggregateCampaignMetrics([
      { source: "google_ads", spent: 0, roas: null, impressions: 0, clicks: 0, conversions: 0 },
    ]);
    expect(t.roas).toBeNull();
  });

  it("hasVerifiedData gates on verified sources only", () => {
    expect(hasVerifiedData([{ source: "manual", impressions: 1000 }])).toBe(false);
    expect(hasVerifiedData([{ source: "google_ads", impressions: 1000 }])).toBe(true);
    expect(hasVerifiedData([{ source: "meta", clicks: 5 }])).toBe(true);
  });

  it("VERIFIED_SOURCES contains only provider sources", () => {
    expect(VERIFIED_SOURCES.has("meta")).toBe(true);
    expect(VERIFIED_SOURCES.has("google_ads")).toBe(true);
    expect(VERIFIED_SOURCES.has("manual")).toBe(false);
  });
});
