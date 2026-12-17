/**
 * Google Ads mutation helpers (Phase 1 - action layer).
 *
 * These are thin, testable wrappers around the `google-ads-api` SDK. They use the
 * Customer service factory (`.campaigns`, `.campaignBudgets`, `.adGroups`,
 * `.adGroupAds`) so the resource field names stay the standard Google Ads REST
 * (snake_case) names. The route layer owns OAuth/connection resolution and the
 * `ad_platform_actions` audit log; this module owns only the platform mutations.
 *
 * Keep this free of DB/express imports so it can be unit-tested in isolation.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

export type AdsCustomer = any;

/** Convert a USD amount to Google Ads micros (1 USD = 1,000,000 micros). */
export function dollarsToMicros(dollars: number): number {
  return Math.round(dollars * 1_000_000);
}

/** "customers/123/campaignBudgets/456" -> "456" */
export function resourceId(resourceName: string | null | undefined): string | null {
  if (!resourceName) return null;
  const parts = resourceName.split("/");
  return parts[parts.length - 1] ?? null;
}

/** Build a YYYY-MM-DD start date (today) for a new campaign. */
function todayIsoDate(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Build distinct RSA headlines/descriptions. Google rejects duplicate asset
 * text (DUPLICATE_ASSET), so single-string inputs are expanded into distinct
 * variants within the character limits (headline 30, description 90).
 */
export function buildRsaCopy(headline: string, description: string): { headlines: string[]; descriptions: string[] } {
  const hBase = headline.trim().slice(0, 30);
  const dBase = (description.trim() || hBase).slice(0, 90);

  const distinct = (base: string, count: number, maxLen: number, templates: Array<(t: string) => string>): string[] => {
    const out: string[] = [];
    const push = (v: string) => {
      const t = v.trim().slice(0, maxLen).trim();
      if (t && !out.includes(t) && out.length < count) out.push(t);
    };
    push(base);
    for (const tpl of templates) { if (out.length < count) push(tpl(base)); }
    let n = 2;
    while (out.length < count) { push(`${base.slice(0, Math.max(1, maxLen - 4))} ${n}`); n++; }
    return out;
  };

  const headlines = distinct(hBase, 3, 30, [t => `Get ${t}`, t => `${t} Today`, t => `Try ${t}`]);
  const descriptions = distinct(dBase, 2, 90, [t => `Learn more: ${t}`, t => `${t} - learn more`]);
  return { headlines, descriptions };
}

export async function createCampaignBudget(
  customer: AdsCustomer,
  name: string,
  amountMicros: number,
  options?: { validateOnly?: boolean },
): Promise<string> {
  const resp = await customer.campaignBudgets.create([
    {
      name,
      amount_micros: amountMicros,
      delivery_method: "STANDARD",
      explicitly_shared: false,
    },
  ], options?.validateOnly ? { validate_only: true } : undefined);
  if (options?.validateOnly) return "customers/dry-run/campaignBudgets/000";
  const resourceName = resp?.results?.[0]?.resource_name as string | undefined;
  if (!resourceName) throw new Error("Google Ads did not return a campaign budget resource name");
  return resourceName;
}

export async function createCampaign(
  customer: AdsCustomer,
  opts: { name: string; budgetResourceName: string; status: "ENABLED" | "PAUSED"; validateOnly?: boolean },
): Promise<string> {
  const resp = await customer.campaigns.create([
    {
      name: opts.name,
      status: opts.status,
      advertising_channel_type: "SEARCH",
      campaign_budget: opts.budgetResourceName,
      bidding_strategy_type: "MANUAL_CPC",
      manual_cpc: { enhanced_cpc_enabled: false },
      contains_eu_political_advertising: "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING",
      start_date: todayIsoDate(),
      end_date: "2037-12-30", // Google Ads sentinel for "no end date"
    },
  ], opts.validateOnly ? { validate_only: true } : undefined);
  if (opts.validateOnly) return "customers/dry-run/campaigns/000";
  const resourceName = resp?.results?.[0]?.resource_name as string | undefined;
  if (!resourceName) throw new Error("Google Ads did not return a campaign resource name");
  return resourceName;
}

export async function createAdGroup(
  customer: AdsCustomer,
  opts: { name: string; campaignResourceName: string; cpcBidMicros: number; validateOnly?: boolean },
): Promise<string> {
  const resp = await customer.adGroups.create([
    {
      name: opts.name,
      status: "ENABLED",
      campaign: opts.campaignResourceName,
      type: "SEARCH_STANDARD",
      cpc_bid_micros: opts.cpcBidMicros,
    },
  ], opts.validateOnly ? { validate_only: true } : undefined);
  if (opts.validateOnly) return "customers/dry-run/adGroups/000";
  const resourceName = resp?.results?.[0]?.resource_name as string | undefined;
  if (!resourceName) throw new Error("Google Ads did not return an ad group resource name");
  return resourceName;
}

/**
 * Create a responsive search ad. RSAs require >=3 headlines and >=2 descriptions,
 * so single-string inputs are padded (duplicated) to satisfy the minimum.
 */
export async function createResponsiveSearchAd(
  customer: AdsCustomer,
  opts: { adGroupResourceName: string; headline: string; description: string; finalUrl: string; validateOnly?: boolean },
): Promise<string> {
  const { headlines, descriptions } = buildRsaCopy(opts.headline, opts.description);

  const resp = await customer.adGroupAds.create([
    {
      ad_group: opts.adGroupResourceName,
      status: "ENABLED",
      ad: {
        final_urls: [opts.finalUrl],
        type: "RESPONSIVE_SEARCH_AD",
        responsive_search_ad: {
          headlines: headlines.map((text) => ({ text })),
          descriptions: descriptions.map((text) => ({ text })),
        },
      },
    },
  ], opts.validateOnly ? { validate_only: true } : undefined);
  if (opts.validateOnly) return "customers/dry-run/adGroupAds/000";
  const resourceName = resp?.results?.[0]?.resource_name as string | undefined;
  if (!resourceName) throw new Error("Google Ads did not return an ad resource name");
  return resourceName;
}

export interface SearchCampaignDryRunInput {
  name: string;
  budgetAmountMicros: number;
  headline: string;
  description: string;
  finalUrl: string;
  status: "ENABLED" | "PAUSED";
}

export interface SearchCampaignDryRunResult {
  budgetResourceName: string;
  campaignResourceName: string;
  adGroupResourceName: string;
  adResourceName: string;
}

/**
 * Validate a full Search campaign chain (budget -> campaign -> ad group ->
 * responsive search ad) against the live Google Ads API in ONE atomic
 * GoogleAdsService.mutate request using validate_only + temporary negative
 * resource IDs.
 *
 * Google only accepts temporary resource IDs within the same request, so the
 * four create operations must be sent together. (The previous per-step
 * validate_only calls chained fake `customers/dry-run/...` resource names,
 * which Google rejects with BAD_RESOURCE_ID: "'dry-run' part of the resource
 * name is invalid.")
 */
export async function validateSearchCampaignDryRun(
  customer: AdsCustomer,
  customerId: string,
  input: SearchCampaignDryRunInput,
): Promise<SearchCampaignDryRunResult> {
  const budgetResourceName = `customers/${customerId}/campaignBudgets/-1`;
  const campaignResourceName = `customers/${customerId}/campaigns/-2`;
  const adGroupResourceName = `customers/${customerId}/adGroups/-3`;
  const adResourceName = `customers/${customerId}/adGroupAds/-4`;

  const { headlines, descriptions } = buildRsaCopy(input.headline, input.description);

  await customer.mutateResources(
    [
      {
        entity: "campaign_budget",
        operation: "create",
        resource: {
          resource_name: budgetResourceName,
          name: `${input.name} Budget`,
          amount_micros: input.budgetAmountMicros,
          delivery_method: "STANDARD",
          explicitly_shared: false,
        },
      },
      {
        entity: "campaign",
        operation: "create",
        resource: {
          resource_name: campaignResourceName,
          name: input.name,
          status: input.status,
          advertising_channel_type: "SEARCH",
          campaign_budget: budgetResourceName,
          bidding_strategy_type: "MANUAL_CPC",
          manual_cpc: { enhanced_cpc_enabled: false },
          contains_eu_political_advertising: "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING",
          start_date: todayIsoDate(),
          end_date: "2037-12-30",
        },
      },
      {
        entity: "ad_group",
        operation: "create",
        resource: {
          resource_name: adGroupResourceName,
          name: `${input.name} Ad Group`,
          status: "ENABLED",
          campaign: campaignResourceName,
          type: "SEARCH_STANDARD",
          cpc_bid_micros: 100_000,
        },
      },
      {
        entity: "ad_group_ad",
        operation: "create",
        resource: {
          ad_group: adGroupResourceName,
          status: "ENABLED",
          ad: {
            final_urls: [input.finalUrl],
            type: "RESPONSIVE_SEARCH_AD",
            responsive_search_ad: {
              headlines: headlines.map((text) => ({ text })),
              descriptions: descriptions.map((text) => ({ text })),
            },
          },
        },
      },
    ],
    { validate_only: true },
  );

  return { budgetResourceName, campaignResourceName, adGroupResourceName, adResourceName };
}

export async function updateCampaignStatus(
  customer: AdsCustomer,
  customerId: string,
  campaignId: string,
  status: "ENABLED" | "PAUSED",
): Promise<void> {
  await customer.campaigns.update([
    {
      resource_name: `customers/${customerId}/campaigns/${campaignId}`,
      status,
    },
  ]);
}

export async function updateCampaignBudgetAmount(
  customer: AdsCustomer,
  budgetResourceName: string,
  amountMicros: number,
): Promise<void> {
  await customer.campaignBudgets.update([
    {
      resource_name: budgetResourceName,
      amount_micros: amountMicros,
    },
  ]);
}

/** Resolve a campaign's budget resource name ("customers/.../campaignBudgets/..."). */
export async function queryCampaignBudgetResourceName(
  customer: AdsCustomer,
  campaignId: string,
): Promise<string | null> {
  const rows = await customer.query(
    `SELECT campaign.campaign_budget FROM campaign WHERE campaign.id = ${campaignId}`,
  );
  const budgetResourceName = rows?.[0]?.campaign?.campaign_budget as string | undefined;
  return budgetResourceName ?? null;
}
