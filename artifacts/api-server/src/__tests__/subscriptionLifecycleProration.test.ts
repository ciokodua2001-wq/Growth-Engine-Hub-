/**
 * Mid-cycle subscription proration + entitlement reconciliation (Phases 3-7).
 *
 * Two layers:
 *  1. PURE financial maths - the approved worked examples (midpoint, one day
 *     remaining, sequential upgrades, exhausted allowance, purchased credits,
 *     unlimited destination, 28/29/30/31-day periods).
 *  2. DB-BACKED reconciliation - against the real Postgres test DB: the
 *     prorated allowance is persisted, every quota resolver honours it, the
 *     purchased-credit ledger is untouched, and a renewal restores the FULL new
 *     plan allowance exactly once.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  db,
  projectsTable,
  usersTable,
  videoWalletsTable,
  planUsageTable,
  subscriptionPeriodEntitlementsTable,
  subscriptionAdjustmentsTable,
} from "@workspace/db";
import {
  applyUpgradeEntitlementReconciliation,
  buildAdjustmentOperationId,
  clearStalePeriodEntitlements,
  computeProratedAllowances,
  computeRemainingFraction,
  getPeriodEntitlement,
  recordAdjustmentLedger,
  resolveEffectiveLimit,
} from "../lib/entitlementReconciliation.js";
import { getUserFeatureQuota, consumeQuota, releaseQuota } from "../lib/planLimits.js";
import { resetMonthlySecondsForUser } from "../lib/videoWallet.js";

const DAY = 86400;

/** Full monthly allowances used by the worked examples (authoritative config). */
const FULL = {
  starter: {
    video_seconds: 120,
    video_blueprints: 8,
    social_posts: 50,
    email_campaigns: 10,
    ads: 10,
    image_generation: 15,
    agent_messages: 200,
    long_form_content: 0,
  } as Record<string, number | null>,
  "get-going": {
    video_seconds: 300,
    video_blueprints: 20,
    social_posts: 100,
    email_campaigns: 30,
    ads: 30,
    image_generation: 30,
    agent_messages: 600,
    long_form_content: 30,
  } as Record<string, number | null>,
  growth: {
    video_seconds: 750,
    video_blueprints: 50,
    social_posts: 200,
    email_campaigns: 60,
    ads: 60,
    image_generation: 60,
    agent_messages: 1000,
    long_form_content: 75,
  } as Record<string, number | null>,
  unlimited: {
    video_seconds: null,
    video_blueprints: null,
    social_posts: null,
    email_campaigns: null,
    ads: null,
    image_generation: null,
    agent_messages: null,
    long_form_content: null,
  } as Record<string, number | null>,
};

const adj = (map: Record<string, { adjusted: number | null }>, f: string) => map[f]?.adjusted;
const usable = (map: Record<string, { adjusted: number | null }>, f: string) => {
  const v = adj(map, f);
  return v === null || v === undefined ? null : Math.floor(v);
};

describe("proration maths - approved worked examples", () => {
  it("Starter -> Growth at exactly the midpoint of a 30-day period ($105 today, 435s / 29 blueprints)", () => {
    const periodStart = new Date("2025-01-01T00:00:00Z");
    const periodEnd = new Date("2025-01-31T00:00:00Z"); // 30 days
    const effectiveAt = new Date("2025-01-16T00:00:00Z"); // 15 days left
    const fraction = computeRemainingFraction(periodStart, periodEnd, effectiveAt);
    expect(fraction).toBeCloseTo(0.5, 9);

    const { allowances } = computeProratedAllowances({
      fromPlan: "starter",
      toPlan: "growth",
      fraction,
      previousFull: FULL.starter,
      newFull: FULL.growth,
    });

    // Video seconds: 120 + (750-120) x 0.5 = 435
    expect(usable(allowances, "video_seconds")).toBe(435);
    // AI blueprints: 8 + (50-8) x 0.5 = 29
    expect(usable(allowances, "video_blueprints")).toBe(29);
    // Social posts: 50 + (200-50) x 0.5 = 125
    expect(usable(allowances, "social_posts")).toBe(125);
    // Email campaigns: 10 + 50 x 0.5 = 35
    expect(usable(allowances, "email_campaigns")).toBe(35);
    // Ad creatives: 10 + 50 x 0.5 = 35
    expect(usable(allowances, "ads")).toBe(35);
    // AI images: 15 + (60-15) x 0.5 = 37.5 -> 37 usable
    expect(usable(allowances, "image_generation")).toBe(37);
    // Forge AI messages: 200 + 800 x 0.5 = 600
    expect(usable(allowances, "agent_messages")).toBe(600);
    // Long-form content: 0 + 75 x 0.5 = 37.5 -> 37 usable
    expect(usable(allowances, "long_form_content")).toBe(37);
  });

  it("consumed usage is subtracted from the ADJUSTED allowance, never from the full plan", () => {
    const fraction = 0.5;
    const { allowances } = computeProratedAllowances({
      fromPlan: "starter",
      toPlan: "growth",
      fraction,
      previousFull: FULL.starter,
      newFull: FULL.growth,
    });
    const consumed = { social_posts: 35, email_campaigns: 7, ads: 8, image_generation: 12, agent_messages: 175, video_seconds: 90, video_blueprints: 6 };
    const remaining = {
      social_posts: usable(allowances, "social_posts")! - consumed.social_posts,
      email_campaigns: usable(allowances, "email_campaigns")! - consumed.email_campaigns,
      ads: usable(allowances, "ads")! - consumed.ads,
      image_generation: usable(allowances, "image_generation")! - consumed.image_generation,
      agent_messages: usable(allowances, "agent_messages")! - consumed.agent_messages,
      video_seconds: usable(allowances, "video_seconds")! - consumed.video_seconds,
      video_blueprints: usable(allowances, "video_blueprints")! - consumed.video_blueprints,
    };
    expect(remaining).toEqual({
      social_posts: 90,
      email_campaigns: 28,
      ads: 27,
      image_generation: 25,
      agent_messages: 425,
      video_seconds: 345,
      video_blueprints: 23,
    });

    // Purchased capacity is ADDITIVE and never reclassified as monthly.
    const purchased = { video_seconds: 120, video_blueprints: 8 };
    expect(remaining.video_seconds + purchased.video_seconds).toBe(465);
    expect(remaining.video_blueprints + purchased.video_blueprints).toBe(31);
  });

  it("near-expiry upgrade (1 day of 30 remaining) grants only the prorated increment", () => {
    const periodStart = new Date("2025-01-01T00:00:00Z");
    const periodEnd = new Date("2025-01-31T00:00:00Z");
    const effectiveAt = new Date("2025-01-30T00:00:00Z"); // 1 day left
    const fraction = computeRemainingFraction(periodStart, periodEnd, effectiveAt);
    expect(fraction).toBeCloseTo(1 / 30, 9);

    const { allowances } = computeProratedAllowances({
      fromPlan: "starter",
      toPlan: "growth",
      fraction,
      previousFull: FULL.starter,
      newFull: FULL.growth,
    });

    expect(usable(allowances, "video_seconds")).toBe(141); // 120 + 630/30
    expect(usable(allowances, "video_blueprints")).toBe(9); // 8 + 42/30 = 9.4
    expect(usable(allowances, "social_posts")).toBe(55); // 50 + 150/30
    // A near-expiry upgrade must NOT hand over the full Growth allowance.
    expect(usable(allowances, "video_seconds")).toBeLessThan(750);
    expect(usable(allowances, "social_posts")).toBeLessThan(200);
  });

  it("multiple sequential upgrades accumulate fractionally (50 + 50x2/3 + 100x1/3 = 116.67 -> 116 usable)", () => {
    // Starter -> Get-Going after one third of the period (2/3 remaining)
    const first = computeProratedAllowances({
      fromPlan: "starter",
      toPlan: "get-going",
      fraction: 2 / 3,
      previousFull: FULL.starter,
      newFull: FULL["get-going"],
    });
    expect(adj(first.allowances, "social_posts")).toBeCloseTo(83.333333, 5);

    // ...then Get-Going -> Growth after two thirds (1/3 remaining)
    const second = computeProratedAllowances({
      fromPlan: "get-going",
      toPlan: "growth",
      fraction: 1 / 3,
      previousFull: FULL["get-going"],
      newFull: FULL.growth,
      existing: first.allowances,
    });
    expect(adj(second.allowances, "social_posts")).toBeCloseTo(116.666666, 5);
    expect(usable(second.allowances, "social_posts")).toBe(116);

    // 80 posts consumed -> 36 remain (never restarted from a fresh 200).
    expect(usable(second.allowances, "social_posts")! - 80).toBe(36);
  });

  it("an exhausted previous allowance still receives the newly earned increment", () => {
    const fraction = 0.5;
    const { allowances } = computeProratedAllowances({
      fromPlan: "starter",
      toPlan: "growth",
      fraction,
      previousFull: FULL.starter,
      newFull: FULL.growth,
    });
    // Customer consumed ALL 50 starter social posts before upgrading.
    expect(usable(allowances, "social_posts")).toBe(125);
    expect(usable(allowances, "social_posts")! - 50).toBe(75);
  });

  it("an unlimited destination plan is an explicit unlimited entitlement", () => {
    const { allowances } = computeProratedAllowances({
      fromPlan: "growth",
      toPlan: "unlimited",
      fraction: 0.5,
      previousFull: FULL.growth,
      newFull: FULL.unlimited,
    });
    expect(allowances.social_posts.adjusted).toBeNull();
    expect(allowances.video_seconds.adjusted).toBeNull();
  });

  it("uses the ACTUAL billing period length (28, 29, 30, 31 days), never an assumed 30", () => {
    const feb = computeRemainingFraction(
      new Date("2025-02-01T00:00:00Z"),
      new Date("2025-03-01T00:00:00Z"), // 28 days
      new Date("2025-02-15T00:00:00Z"), // 14 days left
    );
    expect(feb).toBeCloseTo(0.5, 9);

    const feb29 = computeRemainingFraction(
      new Date("2024-02-01T00:00:00Z"),
      new Date("2024-03-01T00:00:00Z"), // 29 days (leap)
      new Date("2024-02-15T12:00:00Z"),
    );
    expect(feb29).toBeCloseTo(14.5 / 29, 9);

    const jan = computeRemainingFraction(
      new Date("2025-01-01T00:00:00Z"),
      new Date("2025-02-01T00:00:00Z"), // 31 days
      new Date("2025-01-16T12:00:00Z"), // 15.5 days left
    );
    expect(jan).toBeCloseTo(15.5 / 31, 9);

    // A 30-day assumption would have produced a different number here.
    expect(feb).not.toBeCloseTo(14 / 30, 4);
  });
});

// ── DB-backed reconciliation ─────────────────────────────────────────────────
const SUITE = randomUUID().slice(0, 8);
const USER_ID = `__prorate_${SUITE}__`;
const CUSTOMER_ID = `cus_prorate_${SUITE}`;
const SUB_ID = `sub_prorate_${SUITE}`;
const PERIOD_START = new Date("2025-03-01T00:00:00Z");
const PERIOD_END = new Date("2025-03-31T00:00:00Z"); // 30-day period
const MIDPOINT = new Date("2025-03-16T00:00:00Z");

/** Deterministic project id for plan_usage rows (plan_usage.project_id is an FK). */
const PROJECT_ID = 987000 + (parseInt(SUITE.replace(/[^0-9]/g, "") || "1", 10) % 1000);

async function cleanup() {
  await db.delete(subscriptionPeriodEntitlementsTable).where(eq(subscriptionPeriodEntitlementsTable.userId, USER_ID));
  await db.delete(subscriptionAdjustmentsTable).where(eq(subscriptionAdjustmentsTable.userId, USER_ID));
  await db.delete(planUsageTable).where(eq(planUsageTable.userId, USER_ID));
  await db.delete(videoWalletsTable).where(eq(videoWalletsTable.userId, USER_ID));
  await db.delete(projectsTable).where(eq(projectsTable.ownerId, USER_ID));
  await db.delete(usersTable).where(eq(usersTable.id, USER_ID));
}

beforeAll(async () => {
  await cleanup();
  await db.insert(usersTable).values({
    id: USER_ID,
    email: `${USER_ID}@invalid.test`,
    plan: "starter",
    subscriptionStatus: "active",
    stripeCustomerId: CUSTOMER_ID,
    stripeSubscriptionId: SUB_ID,
    subscriptionPeriodStart: PERIOD_START,
    subscriptionPeriodEnd: PERIOD_END,
  });
  await db.insert(projectsTable).values({
    id: PROJECT_ID,
    name: `prorate-${SUITE}`,
    plan: "starter",
    ownerId: USER_ID,
  });
  await db.insert(videoWalletsTable).values({
    userId: USER_ID,
    plan: "starter",
    monthlyVideoSeconds: 120,
    monthlySecondsUsed: 90,
    purchasedVideoSeconds: 120, // Starter Boost purchased separately
    totalPurchasedSeconds: 120,
    purchasedBlueprints: 8,
    totalPurchasedBlueprints: 8,
    totalRenderedSeconds: 0,
    billingPeriodStart: PERIOD_START,
  });
  // Consumed usage in the CURRENT billing period.
  await db.insert(planUsageTable).values([
    { userId: USER_ID, projectId: PROJECT_ID, feature: "video_blueprints", count: 6, periodStart: PERIOD_START },
    { userId: USER_ID, projectId: PROJECT_ID, feature: "social_posts", count: 50, periodStart: PERIOD_START },
    { userId: USER_ID, projectId: PROJECT_ID, feature: "email_campaigns", count: 7, periodStart: PERIOD_START },
  ]);
});

afterAll(async () => {
  await cleanup();
});

beforeEach(async () => {
  // Reset the plan back to Starter and drop any override between tests.
  await db.delete(subscriptionPeriodEntitlementsTable).where(eq(subscriptionPeriodEntitlementsTable.userId, USER_ID));
  await db.delete(subscriptionAdjustmentsTable).where(eq(subscriptionAdjustmentsTable.userId, USER_ID));
  await db
    .update(usersTable)
    .set({ plan: "starter", subscriptionStatus: "active", subscriptionPeriodStart: PERIOD_START, subscriptionPeriodEnd: PERIOD_END })
    .where(eq(usersTable.id, USER_ID));
  await db
    .update(videoWalletsTable)
    .set({ plan: "starter", monthlyVideoSeconds: 120, monthlySecondsUsed: 90, purchasedVideoSeconds: 120, purchasedBlueprints: 8 })
    .where(eq(videoWalletsTable.userId, USER_ID));
  await db
    .delete(planUsageTable)
    .where(and(eq(planUsageTable.userId, USER_ID), eq(planUsageTable.feature, "ads")));
});

describe("DB-backed entitlement reconciliation", () => {
  it("persists the prorated allowance, protects purchased credits and preserves consumption", async () => {
    const result = await applyUpgradeEntitlementReconciliation({
      userId: USER_ID,
      fromPlan: "starter",
      toPlan: "growth",
      periodStart: PERIOD_START,
      periodEnd: PERIOD_END,
      effectiveAt: MIDPOINT,
    });

    expect(result.fraction).toBeCloseTo(0.5, 9);
    expect(result.allowances.video_seconds.adjusted).toBeCloseTo(435, 6);
    expect(result.allowances.video_blueprints.adjusted).toBeCloseTo(29, 6);
    expect(result.consumed.video_blueprints).toBe(6);
    expect(result.purchased.video_seconds).toBe(120);
    expect(result.purchased.video_blueprints).toBe(8);

    // Wallet: adjusted included seconds, consumption preserved, purchased intact.
    const [wallet] = await db.select().from(videoWalletsTable).where(eq(videoWalletsTable.userId, USER_ID));
    expect(wallet.monthlyVideoSeconds).toBe(435);
    expect(wallet.monthlySecondsUsed).toBe(90);
    expect(wallet.purchasedVideoSeconds).toBe(120); // never deleted / reclassified
    expect(wallet.purchasedBlueprints).toBe(8);
    expect(wallet.plan).toBe("growth");

    // Remaining capacity as the customer sees it.
    expect(wallet.monthlyVideoSeconds - wallet.monthlySecondsUsed + wallet.purchasedVideoSeconds).toBe(465);

    // The override row exists for this billing period.
    const override = await getPeriodEntitlement(USER_ID, PERIOD_START);
    expect(override?.plan).toBe("growth");
    expect(override?.allowances.social_posts.adjusted).toBeCloseTo(125, 6);
  });

  it("every quota resolver honours the adjusted allowance (not the full plan limit)", async () => {
    await applyUpgradeEntitlementReconciliation({
      userId: USER_ID,
      fromPlan: "starter",
      toPlan: "growth",
      periodStart: PERIOD_START,
      periodEnd: PERIOD_END,
      effectiveAt: MIDPOINT,
    });

    // Blueprints: adjusted 29, consumed 6 -> 23 remaining (full Growth would be 44).
    const quota = await getUserFeatureQuota(USER_ID, "growth", "video_blueprints");
    expect(quota.limit).toBe(29);
    expect(quota.used).toBe(6);
    expect(quota.remaining).toBe(23);

    // Social posts: adjusted 125, consumed 50 -> 75 remaining.
    const social = await getUserFeatureQuota(USER_ID, "growth", "social_posts");
    expect(social.limit).toBe(125);
    expect(social.remaining).toBe(75);

    const resolved = await resolveEffectiveLimit({
      userId: USER_ID,
      feature: "email_campaigns",
      periodStart: PERIOD_START,
      fallback: 60,
    });
    expect(resolved).toBe(35);
  });

  it("consumption is enforced against the adjusted limit, not the full monthly limit", async () => {
    await applyUpgradeEntitlementReconciliation({
      userId: USER_ID,
      fromPlan: "starter",
      toPlan: "growth",
      periodStart: PERIOD_START,
      periodEnd: PERIOD_END,
      effectiveAt: MIDPOINT,
    });
    const pid = PROJECT_ID;
    await db.delete(planUsageTable).where(and(eq(planUsageTable.userId, USER_ID), eq(planUsageTable.feature, "image_generation")));

    // image_generation: adjusted 37.5 -> 37 usable, nothing consumed yet.
    let allowed = 0;
    for (let i = 0; i < 40; i++) {
      const r = await consumeQuota(pid, "image_generation", 1);
      if (!r.allowed) break;
      allowed++;
    }
    expect(allowed).toBe(37); // NOT 60 (full Growth)
    expect(allowed).toBeLessThan(60);

    // Refund a couple of units and confirm release still works.
    await releaseQuota(pid, "image_generation", 2);
    const after = await getUserFeatureQuota(USER_ID, "growth", "image_generation");
    expect(after.remaining).toBeGreaterThanOrEqual(2);

    await db.delete(planUsageTable).where(and(eq(planUsageTable.userId, USER_ID), eq(planUsageTable.feature, "image_generation")));
  });

  it("a renewal (new billing period) restores the FULL plan allowance exactly once", async () => {
    await applyUpgradeEntitlementReconciliation({
      userId: USER_ID,
      fromPlan: "starter",
      toPlan: "growth",
      periodStart: PERIOD_START,
      periodEnd: PERIOD_END,
      effectiveAt: MIDPOINT,
    });
    // Mid-period: wallet is prorated.
    let [wallet] = await db.select().from(videoWalletsTable).where(eq(videoWalletsTable.userId, USER_ID));
    expect(wallet.monthlyVideoSeconds).toBe(435);

    const nextStart = new Date("2025-03-31T00:00:00Z");
    // Renewal: drop the prior-period override, then sync the wallet for the new period.
    await clearStalePeriodEntitlements(USER_ID, nextStart);
    await resetMonthlySecondsForUser(USER_ID, "growth", nextStart);
    await resetMonthlySecondsForUser(USER_ID, "growth", nextStart); // duplicate delivery

    [wallet] = await db.select().from(videoWalletsTable).where(eq(videoWalletsTable.userId, USER_ID));
    expect(wallet.monthlyVideoSeconds).toBe(750); // full Growth allowance
    expect(wallet.monthlySecondsUsed).toBe(0); // consumption reset once
    expect(wallet.purchasedVideoSeconds).toBe(120); // purchased credit carried forward
    expect(wallet.purchasedBlueprints).toBe(8);

    // And the override is gone, so resolvers fall back to the plan allowance.
    const limit = await resolveEffectiveLimit({
      userId: USER_ID,
      feature: "video_blueprints",
      periodStart: nextStart,
      fallback: 50,
    });
    expect(limit).toBe(50);
  });

  it("the adjustment ledger is idempotent per logical operation id", async () => {
    const operationId = buildAdjustmentOperationId({
      userId: USER_ID,
      subscriptionId: SUB_ID,
      itemId: "si_1",
      fromPriceId: "price_starter",
      toPriceId: "price_growth",
      periodStart: 1000,
      periodEnd: 2000,
      prorationTimestamp: 1500,
      amountCents: 10500,
    });
    // A different previewed amount produces a different logical operation.
    const other = buildAdjustmentOperationId({
      userId: USER_ID,
      subscriptionId: SUB_ID,
      itemId: "si_1",
      fromPriceId: "price_starter",
      toPriceId: "price_growth",
      periodStart: 1000,
      periodEnd: 2000,
      prorationTimestamp: 1500,
      amountCents: 10600,
    });
    expect(operationId).not.toBe(other);

    const base = {
      operationId,
      userId: USER_ID,
      stripeCustomerId: CUSTOMER_ID,
      stripeSubscriptionId: SUB_ID,
      stripeSubscriptionItemId: "si_1",
      fromPlan: "starter",
      toPlan: "growth",
      fromPriceId: "price_starter",
      toPriceId: "price_growth",
      billingPeriodStart: PERIOD_START,
      billingPeriodEnd: PERIOD_END,
      effectiveAt: MIDPOINT,
      prorationTimestamp: 1500,
      amountPreviewed: 10500,
      currency: "usd",
    };

    await recordAdjustmentLedger({ ...base, status: "payment_required", reconciliationStatus: "pending" });
    await recordAdjustmentLedger({
      ...base,
      status: "applied",
      reconciliationStatus: "reconciled",
      amountCharged: 10500,
    });

    const rows = await db
      .select()
      .from(subscriptionAdjustmentsTable)
      .where(eq(subscriptionAdjustmentsTable.userId, USER_ID));
    expect(rows.length).toBe(1); // one logical change -> one row
    expect(rows[0].status).toBe("applied");
    expect(rows[0].reconciliationStatus).toBe("reconciled");
    expect(rows[0].amountCharged).toBe(10500);
  });

  it("a second upgrade in the same period accumulates instead of restarting", async () => {
    // Starter -> Get-Going at 1/3 elapsed (2/3 remaining)
    await applyUpgradeEntitlementReconciliation({
      userId: USER_ID,
      fromPlan: "starter",
      toPlan: "get-going",
      periodStart: PERIOD_START,
      periodEnd: PERIOD_END,
      effectiveAt: new Date("2025-03-11T00:00:00Z"), // 20/30 days left
    });
    const mid = await getPeriodEntitlement(USER_ID, PERIOD_START);
    expect(mid?.allowances.social_posts.adjusted).toBeCloseTo(83.333333, 5);

    // Get-Going -> Growth at 2/3 elapsed (1/3 remaining)
    await applyUpgradeEntitlementReconciliation({
      userId: USER_ID,
      fromPlan: "get-going",
      toPlan: "growth",
      periodStart: PERIOD_START,
      periodEnd: PERIOD_END,
      effectiveAt: new Date("2025-03-21T00:00:00Z"), // 10/30 days left
    });
    const final = await getPeriodEntitlement(USER_ID, PERIOD_START);
    expect(final?.allowances.social_posts.adjusted).toBeCloseTo(116.666666, 5);

    const resolved = await resolveEffectiveLimit({
      userId: USER_ID,
      feature: "social_posts",
      periodStart: PERIOD_START,
      fallback: 200,
    });
    expect(resolved).toBe(116); // floored usable capacity, never 200
  });
});
