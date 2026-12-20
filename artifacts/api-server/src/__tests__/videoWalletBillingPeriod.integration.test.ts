import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { db, usersTable, videoWalletsTable, videoSecondLogsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { getOrCreateWallet, checkVideoSeconds, reserveVideoSeconds, resetMonthlySecondsForUser } from "../lib/videoWallet.js";

/**
 * DB-backed integration test for authoritative subscription-period accounting.
 * Runs against the isolated growthforge_test database (see vitest.setup.ts),
 * not the active Global or Nigeria database. Uses a clearly-identified test user.
 */
const UID = "test_billing_period_agency";
const DEC29 = new Date(2025, 11, 29); // Dec 29 subscription start
const JAN1 = new Date(2026, 0, 1); // calendar month changed
const JAN29 = new Date(2026, 0, 29); // genuine billing anniversary

async function cleanup() {
  await db.delete(videoSecondLogsTable).where(eq(videoSecondLogsTable.userId, UID));
  await db.delete(videoWalletsTable).where(eq(videoWalletsTable.userId, UID));
  await db.delete(usersTable).where(eq(usersTable.id, UID));
}

async function insertUser() {
  await db.insert(usersTable).values({ id: UID, email: "billing-period@test.dev", isTestAccount: true });
}

beforeEach(cleanup);
afterAll(cleanup);

describe("video wallet authoritative billing period (DB integration)", () => {
  it("never replenishes on calendar month; only on authoritative new period", async () => {
    await insertUser();

    // 1. Agency subscription starts Dec 29 → 1,800 seconds.
    await resetMonthlySecondsForUser(UID, "agency", DEC29);
    let w = await getOrCreateWallet(UID);
    expect(w.monthlySecondsTotal).toBe(1800);
    expect(w.monthlySecondsRemaining).toBe(1800);

    // 2. Consume all 1,800 seconds.
    await db.update(videoWalletsTable).set({ monthlySecondsUsed: 1800 }).where(eq(videoWalletsTable.userId, UID));

    // 3-5. Jan 1 (calendar month changed): getOrCreateWallet must NOT reset.
    w = await getOrCreateWallet(UID);
    expect(w.monthlySecondsRemaining).toBe(0);

    // checkVideoSeconds must report exhausted, not replenished.
    const check = await checkVideoSeconds(UID, "agency", 1);
    expect(check.allowed).toBe(false);
    expect(check.balance.monthlySecondsRemaining).toBe(0);

    // 7. Attempt a generation reservation must be refused (insufficient).
    const reserved = await reserveVideoSeconds(UID, 1, 999001, 1, "test reservation", "agency");
    expect(reserved).toBe(false);
    w = await getOrCreateWallet(UID);
    expect(w.monthlySecondsRemaining).toBe(0);

    // 8. Ordinary subscription update (same Dec 29 period) must not reset.
    await resetMonthlySecondsForUser(UID, "agency", DEC29);
    w = await getOrCreateWallet(UID);
    expect(w.monthlySecondsRemaining).toBe(0);

    // 9. Balance remains zero.
    expect(w.monthlySecondsRemaining).toBe(0);

    // 10. Verified Jan 29 renewal → exactly one new 1,800-second allocation.
    await resetMonthlySecondsForUser(UID, "agency", JAN29);
    w = await getOrCreateWallet(UID);
    expect(w.monthlySecondsRemaining).toBe(1800);

    // 12-13. Replay the renewal event → no duplicate allocation.
    await resetMonthlySecondsForUser(UID, "agency", JAN29);
    w = await getOrCreateWallet(UID);
    expect(w.monthlySecondsRemaining).toBe(1800);

    // Exactly one monthly_reset for the initial period + one for the renewal.
    const logs = await db.select().from(videoSecondLogsTable).where(eq(videoSecondLogsTable.userId, UID));
    const resets = logs.filter((l) => l.type === "monthly_reset");
    expect(resets.length).toBe(2);
  });

  it("serializes concurrent renewals so the allowance is never double-allocated", async () => {
    await insertUser();
    await resetMonthlySecondsForUser(UID, "agency", DEC29);
    await db.update(videoWalletsTable).set({ monthlySecondsUsed: 1800 }).where(eq(videoWalletsTable.userId, UID));

    // Fire 10 concurrent renewal events for the SAME new period (Jan 29).
    await Promise.all(
      Array.from({ length: 10 }, () => resetMonthlySecondsForUser(UID, "agency", JAN29)),
    );

    const w = await getOrCreateWallet(UID);
    expect(w.monthlySecondsRemaining).toBe(1800); // not 10x

    const logs = await db.select().from(videoSecondLogsTable).where(eq(videoSecondLogsTable.userId, UID));
    const resets = logs.filter((l) => l.type === "monthly_reset");
    // One initial allocation + exactly one renewal allocation (no duplicates).
    expect(resets.length).toBe(2);
  });

  it("preserves purchased seconds and existing consumption across a renewal", async () => {
    await insertUser();
    await resetMonthlySecondsForUser(UID, "agency", DEC29);
    // Give the wallet 90 purchased seconds + consume 300 monthly seconds.
    await db.update(videoWalletsTable).set({
      monthlySecondsUsed: 300,
      purchasedVideoSeconds: 90,
      totalPurchasedSeconds: 90,
    }).where(eq(videoWalletsTable.userId, UID));

    await resetMonthlySecondsForUser(UID, "agency", JAN29);
    const w = await getOrCreateWallet(UID);
    expect(w.monthlySecondsRemaining).toBe(1800); // monthly refilled
    expect(w.purchasedSecondsRemaining).toBe(90); // purchased preserved
  });

  it("does NOT reset when billing-period info is missing (no calendar fallback)", async () => {
    await insertUser();
    // Create wallet WITHOUT a period (legacy) then set lastResetAt to a past month.
    await resetMonthlySecondsForUser(UID, "agency", undefined);
    await db.update(videoWalletsTable).set({
      monthlySecondsUsed: 1200,
      lastResetAt: new Date(2025, 10, 1), // Nov 1 - calendar would have rolled over
      billingPeriodStart: null,
    }).where(eq(videoWalletsTable.userId, UID));

    // Even though the calendar month has changed, no period info → no reset.
    await resetMonthlySecondsForUser(UID, "agency", undefined);
    const w = await getOrCreateWallet(UID);
    expect(w.monthlySecondsRemaining).toBe(600); // 1800 - 1200, NOT refilled
  });
});
