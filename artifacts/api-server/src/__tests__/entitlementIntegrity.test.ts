/**
 * Entitlement-integrity corrections:
 *  1 one authoritative effective monthly video allowance (a valid prorated
 *    allowance is never overwritten with the full monthly configuration),
 *  2 atomic, recoverable renewal fulfilment (claimed != fulfilled),
 *  3 financially fulfilled period drives consumption resolution,
 *  4 recovery uses the same strict invoice correlation as settlement.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  db,
  usersTable,
  videoWalletsTable,
  subscriptionPeriodEntitlementsTable,
  subscriptionRenewalFulfillmentsTable,
} from "@workspace/db";
import { getOrCreateWallet, resolveEffectiveMonthlySeconds } from "../lib/videoWallet.js";
import {
  fulfilRenewal,
  resolveFulfilledPeriodStart,
  listRecoverableRenewals,
} from "../lib/renewalFulfillments.js";
import { resolvePeriodStart } from "../lib/planLimits.js";

const SUITE = randomUUID().slice(0, 8);
const USER = `__ei_${SUITE}__`;
const SUB = `sub_ei_${SUITE}`;
const PERIOD_START = new Date("2025-07-01T00:00:00Z");
const PERIOD_END = new Date("2025-08-01T00:00:00Z");

async function cleanup() {
  await db.delete(subscriptionRenewalFulfillmentsTable).where(eq(subscriptionRenewalFulfillmentsTable.userId, USER));
  await db.delete(subscriptionPeriodEntitlementsTable).where(eq(subscriptionPeriodEntitlementsTable.userId, USER));
  await db.delete(videoWalletsTable).where(eq(videoWalletsTable.userId, USER));
  await db.delete(usersTable).where(eq(usersTable.id, USER));
}

beforeAll(async () => {
  await cleanup();
  await db.insert(usersTable).values({
    id: USER,
    email: `${USER}@invalid.test`,
    plan: "growth",
    subscriptionStatus: "active",
    stripeSubscriptionId: SUB,
    subscriptionPeriodStart: PERIOD_START,
    subscriptionPeriodEnd: PERIOD_END,
  });
  // Growth subscriber at the midpoint: 435 included seconds, 29 blueprints,
  // 90s/6 blueprints consumed, 120s/8 blueprints purchased.
  await db.insert(videoWalletsTable).values({
    userId: USER,
    plan: "growth",
    monthlyVideoSeconds: 435,
    monthlySecondsUsed: 90,
    purchasedVideoSeconds: 120,
    totalPurchasedSeconds: 120,
    purchasedBlueprints: 8,
    totalPurchasedBlueprints: 8,
    billingPeriodStart: PERIOD_START,
  });
  await db.insert(subscriptionPeriodEntitlementsTable).values({
    userId: USER,
    periodStart: PERIOD_START,
    periodEnd: PERIOD_END,
    plan: "growth",
    allowances: {
      video_seconds: { base: 120, limit: 750, additional: 315, adjusted: 435 },
      video_blueprints: { base: 8, limit: 50, additional: 21, adjusted: 29 },
    } as unknown as Record<string, unknown>,
  });
});
afterAll(cleanup);

describe("1 — effective monthly allowance resolver", () => {
  it("resolves the prorated override instead of the full monthly configuration", async () => {
    const eff = await resolveEffectiveMonthlySeconds(USER, "growth", PERIOD_START);
    expect(eff.fromOverride).toBe(true);
    expect(eff.seconds).toBe(435);
  });

  it("repeated getOrCreateWallet() never overwrites the prorated allowance", async () => {
    for (let i = 0; i < 5; i++) {
      await getOrCreateWallet(USER, "growth");
    }
    const [w] = await db.select().from(videoWalletsTable).where(eq(videoWalletsTable.userId, USER));
    expect(w.monthlyVideoSeconds).toBe(435);
    expect(w.monthlySecondsUsed).toBe(90);
    expect(w.purchasedVideoSeconds).toBe(120);
    expect(w.purchasedBlueprints).toBe(8);
    // 435 - 90 + 120 = 465 available seconds; 29 - 6 + 8 = 31 blueprints
    expect(w.monthlyVideoSeconds - w.monthlySecondsUsed + w.purchasedVideoSeconds).toBe(465);
  });
});

describe("2 — atomic, recoverable renewal fulfilment", () => {
  it("fulfils a settled renewal once, replenishing to the full monthly allowance", async () => {
    const start = new Date("2025-08-01T00:00:00Z");
    const end = new Date("2025-09-01T00:00:00Z");
    const res = await fulfilRenewal({
      userId: USER,
      stripeSubscriptionId: SUB,
      stripeInvoiceId: `in_ren_${SUITE}`,
      billingReason: "subscription_cycle",
      periodStart: start,
      periodEnd: end,
      plan: "growth",
      monthlySecondsAlloc: 750,
      amountPaid: 24900,
    });
    expect(res.fulfilled).toBe(true);

    const [w] = await db.select().from(videoWalletsTable).where(eq(videoWalletsTable.userId, USER));
    expect(w.monthlyVideoSeconds).toBe(750);
    expect(w.monthlySecondsUsed).toBe(0);
    expect(w.purchasedVideoSeconds).toBe(120); // purchased preserved
    expect(w.purchasedBlueprints).toBe(8);

    const [marker] = await db
      .select()
      .from(subscriptionRenewalFulfillmentsTable)
      .where(eq(subscriptionRenewalFulfillmentsTable.stripeInvoiceId, `in_ren_${SUITE}`));
    expect(marker.status).toBe("fulfilled");

    // duplicate delivery: no second replenishment
    const again = await fulfilRenewal({
      userId: USER,
      stripeSubscriptionId: SUB,
      stripeInvoiceId: `in_ren_${SUITE}`,
      billingReason: "subscription_cycle",
      periodStart: start,
      periodEnd: end,
      plan: "growth",
      monthlySecondsAlloc: 750,
      amountPaid: 24900,
    });
    expect(again.alreadyFulfilled).toBe(true);
    const [w2] = await db.select().from(videoWalletsTable).where(eq(videoWalletsTable.userId, USER));
    expect(w2.monthlySecondsUsed).toBe(0);

    // 3 — the financially fulfilled period drives consumption, even after
    // Stripe reports the NEXT period ahead of payment.
    await db
      .update(usersTable)
      .set({ subscriptionPeriodStart: new Date("2025-09-01T00:00:00Z") })
      .where(eq(usersTable.id, USER));
    const period = await resolvePeriodStart(USER);
    expect(period.getTime()).toBe(start.getTime()); // fulfilled, not Stripe-reported
  });

  it("a claimed-but-unfulfilled marker is recoverable, and the customer never pays again", async () => {
    const start = new Date("2025-09-01T00:00:00Z");
    // simulate a crashed fulfilment: marker exists, nothing applied
    await db.insert(subscriptionRenewalFulfillmentsTable).values({
      userId: USER,
      stripeSubscriptionId: SUB,
      stripeInvoiceId: `in_crash_${SUITE}`,
      billingReason: "subscription_cycle",
      periodStart: start,
      periodEnd: new Date("2025-10-01T00:00:00Z"),
      plan: "growth",
      amountPaid: 24900,
      status: "recovery_required",
      attempts: 1,
      lastError: "simulated_failure_after_marker",
    });
    const pending = await listRecoverableRenewals(20);
    expect(pending.some((r) => r.stripeInvoiceId === `in_crash_${SUITE}`)).toBe(true);

    // the worker re-attempts the SAME fulfilment (no new payment involved)
    const res = await fulfilRenewal({
      userId: USER,
      stripeSubscriptionId: SUB,
      stripeInvoiceId: `in_crash_${SUITE}`,
      billingReason: "subscription_cycle",
      periodStart: start,
      periodEnd: new Date("2025-10-01T00:00:00Z"),
      plan: "growth",
      monthlySecondsAlloc: 750,
      amountPaid: 24900,
    });
    expect(res.fulfilled).toBe(true);

    const [marker] = await db
      .select()
      .from(subscriptionRenewalFulfillmentsTable)
      .where(eq(subscriptionRenewalFulfillmentsTable.stripeInvoiceId, `in_crash_${SUITE}`));
    expect(marker.status).toBe("fulfilled");

    const [w] = await db.select().from(videoWalletsTable).where(eq(videoWalletsTable.userId, USER));
    expect(w.monthlyVideoSeconds).toBe(750);
    expect(new Date(w.billingPeriodStart!).getTime()).toBe(start.getTime());
    expect(w.purchasedVideoSeconds).toBe(120);
  });
});
