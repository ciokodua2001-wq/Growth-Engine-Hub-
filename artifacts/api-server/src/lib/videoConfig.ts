import { db } from "@workspace/db";
import { videoConfigTable } from "@workspace/db";

export const VIDEO_CONFIG_DEFAULTS: Record<string, string> = {
  kling_cost_per_credit_usd:    "0.145",
  retail_price_per_second_usd:  "0.2222",
  low_balance_warning_pct:      "25",
  trial_monthly_seconds:        "0",
  starter_monthly_seconds:      "120",
  get_going_monthly_seconds:    "300",
  growth_monthly_seconds:       "750",
  agency_monthly_seconds:       "1800",
};

let _configCache: Record<string, string> | null = null;
let _cacheTime = 0;
const CACHE_TTL_MS = 60_000;

export async function getVideoConfig(): Promise<Record<string, string>> {
  const now = Date.now();
  if (_configCache && now - _cacheTime < CACHE_TTL_MS) return _configCache;

  const rows = await db.select().from(videoConfigTable);
  const config: Record<string, string> = { ...VIDEO_CONFIG_DEFAULTS };
  for (const row of rows) config[row.key] = row.value;

  _configCache = config;
  _cacheTime = now;
  return config;
}

export async function setVideoConfig(key: string, value: string, description?: string): Promise<void> {
  await db
    .insert(videoConfigTable)
    .values({ key, value, description: description ?? null, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: videoConfigTable.key,
      set: { value, updatedAt: new Date() },
    });
  _configCache = null;
}

export async function setVideoConfigs(updates: Record<string, string>): Promise<void> {
  for (const [key, value] of Object.entries(updates)) await setVideoConfig(key, value);
}

export function invalidateVideoConfigCache(): void {
  _configCache = null;
}

export async function getMonthlySecondsByPlan(plan: string): Promise<number> {
  const config = await getVideoConfig();
  const key = `${plan.replace(/-/g, "_")}_monthly_seconds`;
  const raw = config[key];
  if (raw !== undefined) return Math.max(0, parseInt(raw, 10) || 0);
  return 0;
}

export type CreditBundle = {
  seconds: number;
  blueprints: number;       // included additional AI video blueprint capacity
  priceUsd: number;
  label: string;            // pack name
  minutes: number;          // minutes purchased
  equivalent15s: number;    // equivalent number of 15-second commercials
  savingsPct: number;       // savings vs the $10/60s base rate (0 if none)
  highlight?: "recommended" | "best-value";
};

export const CREDIT_BUNDLES: CreditBundle[] = [
  { seconds: 60,   blueprints: 4,   priceUsd: 10,  label: "Quick Boost",  minutes: 1,  equivalent15s: 4,   savingsPct: 0,  highlight: undefined },
  { seconds: 120,  blueprints: 8,   priceUsd: 19,  label: "Starter Boost", minutes: 2,  equivalent15s: 8,   savingsPct: 5,  highlight: undefined },
  { seconds: 300,  blueprints: 20,  priceUsd: 45,  label: "Creator Pack",  minutes: 5,  equivalent15s: 20,  savingsPct: 10, highlight: "recommended" },
  { seconds: 600,  blueprints: 40,  priceUsd: 85,  label: "Business Pack", minutes: 10, equivalent15s: 40,  savingsPct: 15, highlight: undefined },
  { seconds: 1200, blueprints: 80,  priceUsd: 160, label: "Agency Pack",   minutes: 20, equivalent15s: 80,  savingsPct: 20, highlight: "best-value" },
];

export function getBundleBySeconds(seconds: number): CreditBundle | null {
  return CREDIT_BUNDLES.find((b) => b.seconds === seconds) ?? null;
}
