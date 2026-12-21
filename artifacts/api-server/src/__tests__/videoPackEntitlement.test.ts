/**
 * DB-backed integration tests for the approved combined video-pack entitlement
 * (rendering seconds + blueprint capacity credited atomically from one purchase).
 * Runs against the isolated local `growthforge_test` database.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { db, usersTable, videoWalletsTable, videoSecondLogsTable, planUsageTable } from "@workspace/db";
import { eq, and, sql } from "drizzle-orm";
import {
  creditPurchasedSeconds,
  deductPurchasedBlueprints,
  refundPurchasedBlueprints,
  deductVideoSeconds,
  getOrCreateWallet,
  resetMonthlySecondsForUser,
} from "../lib/videoWallet.js";
import { getUserFeatureQuota } from "../lib/planLimits.js";

const UID = "__test_video_pack_entitlement__";

async function cleanup() {
  await db.delete(videoSecondLogsTable).where(eq(videoSecondLogsTable.userId, UID));
  await db.delete(videoWalletsTable).where(eq(videoWalletsTable.userId, UID));
  await db.delete(usersTable).where(eq(usersTable.id, UID));
}

beforeAll(async () => {
  await cleanup();
  await db.insert(usersTable).values({ id: UID, plan: "starter", email: `${UID}@example.com` });
});

afterAll(cleanup);

describe("combined video-pack entitlement (Creator Pack: 300s + 20 blueprints)", () => {
  it("credits both entitlements atomically and never double-credits on replay", async () => {
    // Starter monthly exhausted: 120 used of 120.
    await getOrCreateWallet(UID, "starter");
    await db.update(videoWalletsTable)
      .set({ monthlySecondsUsed: 120, monthlyVideoSeconds: 120, purchasedVideoSeconds: 0, purchasedBlueprints: 0 })
      .where(eq(videoWalletsTable.userId, UID));

    const b1 = await creditPurchasedSeconds(UID, 300, "cs_test_pack_1", 45, "starter", 20);
    expect(b1.purchasedSecondsRemaining).toBe(300);
    expect(b1.purchasedBlueprints).toBe(20);

    // Replay the same Stripe session -> no additional credit.
    const b2 = await creditPurchasedSeconds(UID, 300, "cs_test_pack_1", 45, "starter", 20);
    expect(b2.purchasedSecondsRemaining).toBe(300);
    expect(b2.purchasedBlueprints).toBe(20);

    // Acceptance scenario A: generate one blueprint -> purchased blueprints 19, seconds unchanged.
    const deduct = await deductPurchasedBlueprints(UID, 1, null, "Blueprint generation");
    expect(deduct.ok).toBe(true);
    const b3 = await getOrCreateWallet(UID, "starter");
    expect(b3.purchasedBlueprints).toBe(19);
    expect(b3.purchasedSecondsRemaining).toBe(300);

    // Render a mocked 15s video -> purchased seconds 285, blueprints stay 19.
    await deductVideoSeconds(UID, 15, 990001, null, "Render 15s");
    const b4 = await getOrCreateWallet(UID, "starter");
    expect(b4.purchasedSecondsRemaining).toBe(285);
    expect(b4.purchasedBlueprints).toBe(19);
  });

  it("restores reserved blueprint capacity exactly once on refund", async () => {
    const before = await getOrCreateWallet(UID, "starter");
    const start = before.purchasedBlueprints;

    await deductPurchasedBlueprints(UID, 2, null, "test reserve");
    const mid = await getOrCreateWallet(UID, "starter");
    expect(mid.purchasedBlueprints).toBe(start - 2);

    await refundPurchasedBlueprints(UID, 2, null, "test refund");
    const after = await getOrCreateWallet(UID, "starter");
    expect(after.purchasedBlueprints).toBe(start);
  });

  it("is idempotent on operation replay: duplicate deduct + duplicate refund do not double-move balance", async () => {
    await db.update(videoWalletsTable)
      .set({ purchasedBlueprints: 10 })
      .where(eq(videoWalletsTable.userId, UID));
    const before = await getOrCreateWallet(UID, "starter");
    const start = before.purchasedBlueprints;
    const opKey = "test_op_duplicate_refund";

    const d1 = await deductPurchasedBlueprints(UID, 2, null, "reserve", opKey);
    const d2 = await deductPurchasedBlueprints(UID, 2, null, "reserve", opKey);
    expect(d1.ok && d2.ok).toBe(true);
    const afterDeduct = await getOrCreateWallet(UID, "starter");
    expect(afterDeduct.purchasedBlueprints).toBe(start - 2);

    await refundPurchasedBlueprints(UID, 2, null, "refund", opKey + ":refund");
    await refundPurchasedBlueprints(UID, 2, null, "refund", opKey + ":refund");
    const afterRefund = await getOrCreateWallet(UID, "starter");
    expect(afterRefund.purchasedBlueprints).toBe(start);
  });

  it("concurrent distinct operations cannot both consume the final blueprint", async () => {
    await db.update(videoWalletsTable)
      .set({ purchasedBlueprints: 1 })
      .where(eq(videoWalletsTable.userId, UID));

    const results = await Promise.all([
      deductPurchasedBlueprints(UID, 1, null, "concurrent A", "test_concurrent_a"),
      deductPurchasedBlueprints(UID, 1, null, "concurrent B", "test_concurrent_b"),
    ]);
    const okCount = results.filter((r) => r.ok).length;
    expect(okCount).toBe(1);
    const after = await getOrCreateWallet(UID, "starter");
    expect(after.purchasedBlueprints).toBe(0);
  });

  it("rejects deduction when purchased blueprint balance is insufficient", async () => {
    const balance = await getOrCreateWallet(UID, "starter");
    const r = await deductPurchasedBlueprints(UID, balance.purchasedBlueprints + 100, null, "overdraw");
    expect(r.ok).toBe(false);
    const after = await getOrCreateWallet(UID, "starter");
    expect(after.purchasedBlueprints).toBe(balance.purchasedBlueprints);
  });
});


describe("combined video-pack entitlement — Scenario B (Starter renewal)", () => {
  it("replenishes monthly, preserves purchased seconds + blueprints", async () => {
    const P1 = new Date("2026-01-01T00:00:00.000Z");
    const P2 = new Date("2026-02-01T00:00:00.000Z");

    // User subscription period P1 -> P2.
    await db.update(usersTable).set({ subscriptionPeriodStart: P1 }).where(eq(usersTable.id, UID));

    // Post-scenario-A wallet state: purchased 285s + 19 blueprints, monthly exhausted.
    await getOrCreateWallet(UID, "starter");
    await db.update(videoWalletsTable).set({
      plan: "starter",
      monthlyVideoSeconds: 120,
      monthlySecondsUsed: 120,
      purchasedVideoSeconds: 285,
      purchasedBlueprints: 19,
      billingPeriodStart: P1,
    }).where(eq(videoWalletsTable.userId, UID));

    // Monthly blueprints exhausted in P1 (8 used).
    await db.delete(planUsageTable).where(and(eq(planUsageTable.userId, UID), eq(planUsageTable.feature, "video_blueprints")));
    await db.insert(planUsageTable).values({ userId: UID, feature: "video_blueprints", count: 8, periodStart: P1 });

    // Authoritative Starter renewal into P2.
    await db.update(usersTable).set({ subscriptionPeriodStart: P2 }).where(eq(usersTable.id, UID));
    await resetMonthlySecondsForUser(UID, "starter", P2);

    const bal = await getOrCreateWallet(UID, "starter");
    expect(bal.monthlySecondsRemaining).toBe(120);
    expect(bal.purchasedSecondsRemaining).toBe(285);
    expect(bal.totalRemaining).toBe(405);

    const bp = await getUserFeatureQuota(UID, "starter", "video_blueprints");
    expect(bp.remaining).toBe(8);          // monthly replenished in new period
    expect(bal.purchasedBlueprints).toBe(19); // purchased preserved
    expect(bp.remaining + bal.purchasedBlueprints).toBe(27);
  });
});
