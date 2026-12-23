import { and, eq, lt } from "drizzle-orm";
import { db } from "@workspace/db";
import {
  subscriptionPeriodEntitlementsTable,
  subscriptionAdjustmentsTable,
  planUsageTable,
  videoWalletsTable,
} from "@workspace/db";
import { PLAN_LIMITS, type PaidPlan, type PlanFeature } from "./planLimits.js";
import { getMonthlySecondsByPlan } from "./videoConfig.js";
import { logger } from "./logger.js";

/**
 * Mid-cycle entitlement reconciliation (Phases 4-6).
 *
 * Stripe is authoritative for the MONEY. This module is authoritative for the
 * OPERATIONAL entitlements the customer gets for the remainder of the current
 * billing period.
 *
 *   remainingFraction      = (periodEnd − effectiveAt) / (periodEnd − periodStart)
 *   additionalAllowance    = (newPlanAllowance − previousPlanAllowance) × fraction
 *   adjustedAllowance      = existingCurrentPeriodAllowance + additionalAllowance
 *   availableIncluded      = adjustedAllowance − consumed − outstandingReservations
 *   totalAvailable         = availableIncluded + purchasedBalance
 *
 * Notes:
 *  - Fractions are retained (never rounded per-upgrade) so multiple sequential
 *    upgrades in one period accumulate correctly.
 *  - Usable capacity is floored only when comparing to a consumption counter,
 *    because consumables are indivisible units.
 *  - `null` means unlimited (an explicit entitlement, never a failed lookup).
 */

export const VIDEO_SECONDS_FEATURE = "video_seconds";

import type { AllowanceEntry, AllowanceMap } from "./periodEntitlements.js";
import { getPeriodEntitlement } from "./periodEntitlements.js";
export type { AllowanceEntry, AllowanceMap };

/** Full monthly allowance for a feature on a plan (including video seconds). */
export async function fullMonthlyAllowance(plan: string, feature: string): Promise<number | null> {
  if (feature === VIDEO_SECONDS_FEATURE) {
    const secs = await getMonthlySecondsByPlan(plan);
    return secs > 0 ? secs : null;
  }
  const map = PLAN_LIMITS[plan as PaidPlan];
  if (!map) return 0;
  const v = map[feature as PlanFeature];
  return v === undefined ? 0 : v;
}

/** Every metered feature for a plan pair (union of both plans + video seconds). */
async function featureUniverse(fromPlan: string, toPlan: string): Promise<string[]> {
  const from = PLAN_LIMITS[fromPlan as PaidPlan] ?? {};
  const to = PLAN_LIMITS[toPlan as PaidPlan] ?? {};
  return Array.from(new Set([...Object.keys(from), ...Object.keys(to), VIDEO_SECONDS_FEATURE]));
}

export function computeRemainingFraction(
  periodStart: Date,
  periodEnd: Date,
  effectiveAt: Date,
): number {
  const total = periodEnd.getTime() - periodStart.getTime();
  if (total <= 0) return 0;
  const remaining = periodEnd.getTime() - effectiveAt.getTime();
  if (remaining <= 0) return 0;
  if (remaining >= total) return 1;
  return remaining / total;
}

export interface ProrationComputation {
  fraction: number;
  allowances: AllowanceMap;
  previous: AllowanceMap;
  additional: AllowanceMap;
}

/**
 * Pure computation of the adjusted current-period allowances for one plan change.
 * `existing` is the already-adjusted allowance map for this period (from a prior
 * upgrade in the same period), if any.
 */
export function computeProratedAllowances(params: {
  fromPlan: string;
  toPlan: string;
  fraction: number;
  previousFull: Record<string, number | null>;
  newFull: Record<string, number | null>;
  existing?: Record<string, AllowanceEntry> | null;
}): ProrationComputation {
  const { fromPlan, toPlan, fraction, previousFull, newFull, existing } = params;
  const f = Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : 0;
  const features = new Set([
    ...Object.keys(previousFull),
    ...Object.keys(newFull),
    ...Object.keys(existing ?? {}),
  ]);

  const allowances: AllowanceMap = {};
  const previous: AllowanceMap = {};
  const additional: AllowanceMap = {};

  const round = (n: number) => Math.round(n * 1e6) / 1e6;

  for (const feature of features) {
    const fromLimit = previousFull[feature] ?? null;
    const toLimit = newFull[feature] ?? null;

    // Unlimited destination is an explicit entitlement.
    if (toLimit === null) {
      allowances[feature] = { base: fromLimit, limit: null, additional: null, adjusted: null };
      previous[feature] = { base: fromLimit, limit: fromLimit, additional: null, adjusted: fromLimit };
      additional[feature] = { base: 0, limit: null, additional: null, adjusted: null };
      continue;
    }
    // Previous plan unlimited -> no meaningful delta; keep unlimited for the period.
    if (fromLimit === null) {
      allowances[feature] = { base: null, limit: toLimit, additional: null, adjusted: null };
      previous[feature] = { base: null, limit: null, additional: null, adjusted: null };
      additional[feature] = { base: 0, limit: toLimit, additional: null, adjusted: null };
      continue;
    }

    const existingEntry = existing?.[feature];
    const base = existingEntry?.adjusted ?? fromLimit;
    if (base === null) {
      allowances[feature] = { base: null, limit: toLimit, additional: null, adjusted: null };
      previous[feature] = { base: null, limit: fromLimit, additional: null, adjusted: null };
      additional[feature] = { base: 0, limit: toLimit, additional: null, adjusted: null };
      continue;
    }

    const delta = toLimit - fromLimit;
    const add = round(delta * f);
    const adjusted = Math.max(0, round(base + add));

    allowances[feature] = { base, limit: toLimit, additional: add, adjusted };
    previous[feature] = {
      base: fromLimit,
      limit: fromLimit,
      additional: null,
      adjusted: base,
    };
    additional[feature] = { base: 0, limit: toLimit, additional: add, adjusted: add };
  }

  return { fraction: f, allowances, previous, additional };
}

/** Build the full-allowance maps for a plan pair (async because of video seconds). */
export async function fullAllowanceMaps(
  fromPlan: string,
  toPlan: string,
): Promise<{ previousFull: Record<string, number | null>; newFull: Record<string, number | null> }> {
  const features = await featureUniverse(fromPlan, toPlan);
  const previousFull: Record<string, number | null> = {};
  const newFull: Record<string, number | null> = {};
  for (const f of features) {
    previousFull[f] = await fullMonthlyAllowance(fromPlan, f);
    newFull[f] = await fullMonthlyAllowance(toPlan, f);
  }
  return { previousFull, newFull };
}

export {
  getPeriodEntitlement,
  resolveEffectiveLimit,
  clearStalePeriodEntitlements,
} from "./periodEntitlements.js";

/** Snapshot of consumption counters + purchased balances (for the ledger). */
export async function snapshotConsumption(userId: string, periodStart: Date): Promise<{
  consumed: Record<string, number>;
  purchased: Record<string, number>;
}> {
  const rows = await db
    .select({ feature: planUsageTable.feature, count: planUsageTable.count })
    .from(planUsageTable)
    .where(
      and(
        eq(planUsageTable.userId, userId),
        eq(planUsageTable.periodStart, periodStart),
      ),
    );
  const consumed: Record<string, number> = {};
  for (const r of rows) consumed[r.feature] = r.count;

  const [wallet] = await db
    .select({
      purchasedSeconds: videoWalletsTable.purchasedVideoSeconds,
      purchasedBlueprints: videoWalletsTable.purchasedBlueprints,
      monthlyUsed: videoWalletsTable.monthlySecondsUsed,
    })
    .from(videoWalletsTable)
    .where(eq(videoWalletsTable.userId, userId));

  const purchased: Record<string, number> = {};
  if (wallet) {
    consumed[VIDEO_SECONDS_FEATURE] = wallet.monthlyUsed;
    purchased[VIDEO_SECONDS_FEATURE] = wallet.purchasedSeconds;
    purchased.video_blueprints = wallet.purchasedBlueprints;
  }
  return { consumed, purchased };
}

export interface ReconcileUpgradeParams {
  userId: string;
  fromPlan: string;
  toPlan: string;
  periodStart: Date;
  periodEnd: Date;
  effectiveAt: Date;
}

export interface ReconcileUpgradeResult extends ProrationComputation {
  consumed: Record<string, number>;
  purchased: Record<string, number>;
}

/**
 * Apply the entitlement side of a confirmed mid-cycle upgrade (idempotent by
 * caller-supplied operation id at the ledger level; this function is safe to
 * re-run for the same period because it accumulates from the stored override).
 */
export async function applyUpgradeEntitlementReconciliation(
  params: ReconcileUpgradeParams,
): Promise<ReconcileUpgradeResult> {
  const { userId, fromPlan, toPlan, periodStart, periodEnd, effectiveAt } = params;
  const fraction = computeRemainingFraction(periodStart, periodEnd, effectiveAt);
  const { previousFull, newFull } = await fullAllowanceMaps(fromPlan, toPlan);

  const result = await db.transaction(async (tx) => {
    // Serialize concurrent plan changes for this account+period.
    const [existingRow] = await tx
      .select()
      .from(subscriptionPeriodEntitlementsTable)
      .where(
        and(
          eq(subscriptionPeriodEntitlementsTable.userId, userId),
          eq(subscriptionPeriodEntitlementsTable.periodStart, periodStart),
        ),
      )
      .for("update");

    const existing = (existingRow?.allowances ?? null) as AllowanceMap | null;
    // Only accumulate from a prior adjustment in the SAME plan lineage.
    const usableExisting = existing && existingRow?.plan === fromPlan ? existing : null;

    const computed = computeProratedAllowances({
      fromPlan,
      toPlan,
      fraction,
      previousFull,
      newFull,
      existing: usableExisting,
    });

    if (existingRow) {
      await tx
        .update(subscriptionPeriodEntitlementsTable)
        .set({
          plan: toPlan,
          periodEnd,
          allowances: computed.allowances,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(subscriptionPeriodEntitlementsTable.userId, userId),
            eq(subscriptionPeriodEntitlementsTable.periodStart, periodStart),
          ),
        );
    } else {
      await tx.insert(subscriptionPeriodEntitlementsTable).values({
        userId,
        periodStart,
        periodEnd,
        plan: toPlan,
        allowances: computed.allowances,
        updatedAt: new Date(),
      });
    }

    // Video wallet: apply the adjusted monthly allowance WITHOUT touching
    // consumed seconds or purchased balances.
    const videoEntry = computed.allowances[VIDEO_SECONDS_FEATURE];
    if (videoEntry && typeof videoEntry.adjusted === "number") {
      const adjustedSeconds = Math.max(0, Math.floor(videoEntry.adjusted));
      const [wallet] = await tx
        .select()
        .from(videoWalletsTable)
        .where(eq(videoWalletsTable.userId, userId))
        .for("update");
      if (wallet) {
        await tx
          .update(videoWalletsTable)
          .set({
            plan: toPlan,
            monthlyVideoSeconds: adjustedSeconds,
            // purchasedVideoSeconds / purchasedBlueprints intentionally untouched
            updatedAt: new Date(),
          })
          .where(eq(videoWalletsTable.userId, userId));
      }
    }

    return computed;
  });

  const { consumed, purchased } = await snapshotConsumption(userId, periodStart);

  logger.info(
    {
      userId,
      fromPlan,
      toPlan,
      fraction: result.fraction,
      adjustedVideo: result.allowances[VIDEO_SECONDS_FEATURE]?.adjusted,
      adjustedBlueprints: result.allowances.video_blueprints?.adjusted,
      adjustedSocial: result.allowances.social_posts?.adjusted,
    },
    "Upgrade entitlement reconciliation applied",
  );

  return { ...result, consumed, purchased };
}

/** Record the ledger row for a subscription change (idempotent by operationId). */
export async function recordAdjustmentLedger(input: {
  operationId: string;
  userId: string;
  stripeCustomerId?: string | null;
  stripeSubscriptionId: string;
  stripeSubscriptionItemId?: string | null;
  fromPlan: string;
  toPlan: string;
  fromPriceId?: string | null;
  toPriceId: string;
  billingPeriodStart?: Date | null;
  billingPeriodEnd?: Date | null;
  effectiveAt: Date;
  prorationTimestamp?: number | null;
  remainingFraction?: number | null;
  previousAllowances?: unknown;
  additionalAllowances?: unknown;
  adjustedAllowances?: unknown;
  consumedAtUpgrade?: unknown;
  purchasedAtUpgrade?: unknown;
  stripeInvoiceId?: string | null;
  stripePaymentIntentId?: string | null;
  amountPreviewed?: number | null;
  amountCharged?: number | null;
  currency?: string | null;
  status: string;
  reconciliationStatus?: string;
  failureReason?: string | null;
}): Promise<{ id: number; operationId: string } | null> {
  try {
    const [row] = await db
      .insert(subscriptionAdjustmentsTable)
      .values({
        operationId: input.operationId,
        userId: input.userId,
        stripeCustomerId: input.stripeCustomerId ?? null,
        stripeSubscriptionId: input.stripeSubscriptionId,
        stripeSubscriptionItemId: input.stripeSubscriptionItemId ?? null,
        fromPlan: input.fromPlan,
        toPlan: input.toPlan,
        fromPriceId: input.fromPriceId ?? null,
        toPriceId: input.toPriceId,
        billingPeriodStart: input.billingPeriodStart ?? null,
        billingPeriodEnd: input.billingPeriodEnd ?? null,
        effectiveAt: input.effectiveAt,
        prorationTimestamp: input.prorationTimestamp ?? null,
        remainingFraction: input.remainingFraction != null ? String(input.remainingFraction) : null,
        previousAllowances: input.previousAllowances ?? null,
        additionalAllowances: input.additionalAllowances ?? null,
        adjustedAllowances: input.adjustedAllowances ?? null,
        consumedAtUpgrade: input.consumedAtUpgrade ?? null,
        purchasedAtUpgrade: input.purchasedAtUpgrade ?? null,
        stripeInvoiceId: input.stripeInvoiceId ?? null,
        stripePaymentIntentId: input.stripePaymentIntentId ?? null,
        amountPreviewed: input.amountPreviewed ?? null,
        amountCharged: input.amountCharged ?? null,
        currency: input.currency ?? null,
        status: input.status,
        reconciliationStatus: input.reconciliationStatus ?? "pending",
        failureReason: input.failureReason ?? null,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: subscriptionAdjustmentsTable.operationId,
        set: {
          status: input.status,
          reconciliationStatus: input.reconciliationStatus ?? "pending",
          amountCharged: input.amountCharged ?? null,
          stripeInvoiceId: input.stripeInvoiceId ?? null,
          stripePaymentIntentId: input.stripePaymentIntentId ?? null,
          adjustedAllowances: input.adjustedAllowances ?? null,
          additionalAllowances: input.additionalAllowances ?? null,
          remainingFraction: input.remainingFraction != null ? String(input.remainingFraction) : null,
          failureReason: input.failureReason ?? null,
          updatedAt: new Date(),
        },
      })
      .returning({ id: subscriptionAdjustmentsTable.id, operationId: subscriptionAdjustmentsTable.operationId });
    return row ?? null;
  } catch (err) {
    logger.error({ err, operationId: input.operationId }, "Failed to record subscription adjustment ledger row");
    return null;
  }
}

/**
 * Deterministic logical operation id for a mid-cycle plan change.
 *
 * Bound to the authenticated account, the Stripe subscription, the subscription
 * ITEM, both prices, the billing period, the proration timestamp and the
 * previewed amount. A retry / duplicate confirmation of the same logical change
 * therefore reuses ONE operation id (and one Stripe idempotency key), while a
 * different change (or a stale confirmation whose amount no longer matches)
 * produces a different id and can never inherit a previous result.
 */
export function buildAdjustmentOperationId(params: {
  userId: string;
  subscriptionId: string;
  itemId: string;
  fromPriceId: string;
  toPriceId: string;
  periodStart: number | null;
  periodEnd: number | null;
  prorationTimestamp: number;
  amountCents: number;
}): string {
  const raw = [
    "plan-change",
    params.userId,
    params.subscriptionId,
    params.itemId,
    params.fromPriceId,
    params.toPriceId,
    params.periodStart ?? "na",
    params.periodEnd ?? "na",
    params.prorationTimestamp,
    params.amountCents,
  ].join(":");
  // Stable short hash (djb2) so the key stays well under Stripe's 255-char limit.
  let h = 5381;
  for (let i = 0; i < raw.length; i++) {
    h = ((h << 5) + h + raw.charCodeAt(i)) | 0;
  }
  return `adj_${(h >>> 0).toString(36)}_${params.prorationTimestamp}_${params.amountCents}`;
}

/** Look up an already-APPLIED adjustment for this logical operation id. */
export async function findAppliedAdjustment(
  operationId: string,
): Promise<{ id: number; status: string; amountCharged: number | null } | null> {
  const [row] = await db
    .select({
      id: subscriptionAdjustmentsTable.id,
      status: subscriptionAdjustmentsTable.status,
      amountCharged: subscriptionAdjustmentsTable.amountCharged,
    })
    .from(subscriptionAdjustmentsTable)
    .where(eq(subscriptionAdjustmentsTable.operationId, operationId));
  if (!row) return null;
  if (row.status !== "applied") return null;
  return row;
}

/** Features shown in the customer-facing "your updated production capacity" table. */
const CAPACITY_ROWS: Array<{ feature: string; label: string; unit: string; includePurchased?: boolean }> = [
  { feature: VIDEO_SECONDS_FEATURE, label: "Video time", unit: "seconds", includePurchased: true },
  { feature: "video_blueprints", label: "AI blueprints", unit: "blueprints", includePurchased: true },
  { feature: "social_posts", label: "Social posts", unit: "posts" },
  { feature: "email_campaigns", label: "Email campaigns", unit: "campaigns" },
  { feature: "image_generation", label: "AI images", unit: "images" },
  { feature: "agent_messages", label: "Forge AI messages", unit: "messages" },
];

export interface CapacityPreviewRow {
  feature: string;
  label: string;
  unit: string;
  beforeRemaining: number | null;
  afterRemaining: number | null;
}

/**
 * Before/after remaining capacity for the upgrade confirmation modal.
 * `null` means unlimited. Purchased capacity is included where applicable and
 * is identical before and after (it is never reclassified or reduced).
 */
export async function buildCapacityPreview(params: {
  userId: string;
  fromPlan: string;
  toPlan: string;
  periodStart: Date;
  periodEnd: Date;
  effectiveAt: Date;
}): Promise<{ rows: CapacityPreviewRow[]; fraction: number }> {
  const { userId, fromPlan, toPlan, periodStart, periodEnd, effectiveAt } = params;
  const fraction = computeRemainingFraction(periodStart, periodEnd, effectiveAt);
  const { previousFull, newFull } = await fullAllowanceMaps(fromPlan, toPlan);
  const existing = await getPeriodEntitlement(userId, periodStart);
  const computed = computeProratedAllowances({
    fromPlan,
    toPlan,
    fraction,
    previousFull,
    newFull,
    existing: existing && existing.plan === fromPlan ? existing.allowances : null,
  });
  const { consumed, purchased } = await snapshotConsumption(userId, periodStart);

  const rows: CapacityPreviewRow[] = CAPACITY_ROWS.map((row) => {
    const beforeEntry = existing?.allowances?.[row.feature];
    const beforeLimitRaw = beforeEntry
      ? beforeEntry.adjusted
      : (previousFull[row.feature] ?? null);
    const afterLimitRaw = computed.allowances[row.feature]?.adjusted ?? null;

    const extra = row.includePurchased ? (purchased[row.feature] ?? 0) : 0;
    const used = consumed[row.feature] ?? 0;

    const remaining = (limit: number | null) =>
      limit === null ? null : Math.max(0, Math.floor(limit) - used) + extra;

    return {
      feature: row.feature,
      label: row.label,
      unit: row.unit,
      beforeRemaining: remaining(beforeLimitRaw),
      afterRemaining: remaining(afterLimitRaw),
    };
  });

  return { rows, fraction };
}
