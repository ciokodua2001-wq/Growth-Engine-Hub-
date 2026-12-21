/**
 * Verified campaign-metric aggregation. Kept pure so it can be unit-tested
 * against known synthetic datasets (see __tests__/campaignMetrics.test.ts).
 */

export interface CampaignMetricRow {
  source?: string | null;
  spent?: number | string | null;
  roas?: number | null;
  impressions?: number | null;
  clicks?: number | null;
  conversions?: number | null;
}

export interface CampaignMetricTotals {
  impressions: number;
  clicks: number;
  conversions: number;
  spend: number;
  revenue: number;
  /** Aggregate ROAS = total attributable revenue / total ad spend (null = not available). */
  roas: number | null;
}

/** Provenance gate: only connected-provider metrics count as verified. */
export const VERIFIED_SOURCES = new Set(["meta", "google_ads"]);

export function hasVerifiedData(rows: CampaignMetricRow[]): boolean {
  return rows.some(
    (r) =>
      VERIFIED_SOURCES.has(r.source ?? "") &&
      ((r.impressions ?? 0) > 0 || (r.clicks ?? 0) > 0 || (r.conversions ?? 0) > 0 || Number(r.spent ?? 0) > 0),
  );
}

export function aggregateCampaignMetrics(rows: CampaignMetricRow[]): CampaignMetricTotals {
  const totals: CampaignMetricTotals = {
    impressions: 0,
    clicks: 0,
    conversions: 0,
    spend: 0,
    revenue: 0,
    roas: null,
  };

  // Only verified (provider-synced) rows contribute. Manual entries are excluded.
  const verified = rows.filter((r) => VERIFIED_SOURCES.has(r.source ?? ""));

  let roasRevenue = 0;
  let roasSpend = 0;

  for (const r of verified) {
    totals.impressions += r.impressions ?? 0;
    totals.clicks += r.clicks ?? 0;
    totals.conversions += r.conversions ?? 0;

    const spend = Number(r.spent ?? 0);
    totals.spend += spend;

    const roas = r.roas == null ? null : Number(r.roas);
    if (roas != null && spend > 0) {
      // Derive attributable revenue from each campaign's ROAS × spend, then
      // aggregate portfolio ROAS as total revenue / total spend (NOT max/avg).
      const revenue = roas * spend;
      totals.revenue += revenue;
      roasRevenue += revenue;
      roasSpend += spend;
    }
  }

  if (roasSpend > 0) {
    totals.roas = Math.round((roasRevenue / roasSpend) * 100) / 100;
  }

  return totals;
}
