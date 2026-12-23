/**
 * Financial-integrity corrections:
 *  - authoritative quotations (expiry, cross-account, replay, amount authority),
 *  - authoritative settlement detection (never default a missing amount to $0),
 *  - proration-line parsing across Stripe invoice shapes,
 *  - exactly-once entitlement application and durable recovery without re-charging.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  db,
  usersTable,
  videoWalletsTable,
  subscriptionAdjustmentsTable,
  subscriptionQuotationsTable,
  subscriptionPeriodEntitlementsTable,
} from "@workspace/db";
import {
  isProrationLine,
  summariseInvoicePreview,
  validateQuotation,
  consumeQuotation,
  QUOTATION_TTL_MS,
} from "../lib/subscriptionQuotations.js";
import {
  invoiceIsSettled,
  applyAdjustmentEntitlements,
  recoverAdjustment,
  backoffMs,
  persistAdjustmentIntent,
  buildAdjustmentIntent,
} from "../lib/subscriptionUpgrade.js";
import { computeProratedAllowances, fullAllowanceMaps } from "../lib/entitlementReconciliation.js";

const SUITE = randomUUID().slice(0, 8);
const USER_A = `__fin_a_${SUITE}__`;
const USER_B = `__fin_b_${SUITE}__`;

async function cleanup() {
  for (const u of [USER_A, USER_B]) {
    await db.delete(subscriptionQuotationsTable).where(eq(subscriptionQuotationsTable.userId, u));
    await db.delete(subscriptionAdjustmentsTable).where(eq(subscriptionAdjustmentsTable.userId, u));
    await db.delete(subscriptionPeriodEntitlementsTable).where(eq(subscriptionPeriodEntitlementsTable.userId, u));
    await db.delete(videoWalletsTable).where(eq(videoWalletsTable.userId, u));
    await db.delete(usersTable).where(eq(usersTable.id, u));
  }
}

const PERIOD_START = new Date("2025-05-01T00:00:00Z");
const PERIOD_END = new Date("2025-05-31T00:00:00Z");
const MIDPOINT = new Date("2025-05-16T00:00:00Z");

beforeAll(async () => {
  await cleanup();
  await db.insert(usersTable).values([
    { id: USER_A, email: `${USER_A}@invalid.test`, plan: "starter", subscriptionStatus: "active", stripeSubscriptionId: `sub_a_${SUITE}` },
    { id: USER_B, email: `${USER_B}@invalid.test`, plan: "starter", subscriptionStatus: "active" },
  ]);
  await db.insert(videoWalletsTable).values([
    { userId: USER_A, plan: "starter", monthlyVideoSeconds: 120, monthlySecondsUsed: 90, purchasedVideoSeconds: 120, totalPurchasedSeconds: 120, purchasedBlueprints: 8, totalPurchasedBlueprints: 8, billingPeriodStart: PERIOD_START },
  ]);
});

afterAll(async () => {
  await cleanup();
});

async function insertQuotation(id: string, userId: string, patch: Partial<typeof subscriptionQuotationsTable.$inferInsert> = {}) {
  await db.insert(subscriptionQuotationsTable).values({
    id,
    userId,
    stripeCustomerId: `cus_${userId}`,
    stripeSubscriptionId: `sub_${userId}`,
    stripeSubscriptionItemId: "si_1",
    fromPlan: "starter",
    toPlan: "growth",
    fromPriceId: "price_starter",
    toPriceId: "price_growth",
    direction: "upgrade",
    periodStart: PERIOD_START,
    periodEnd: PERIOD_END,
    prorationTimestamp: Math.floor(MIDPOINT.getTime() / 1000),
    preview: { dueTodayCents: 10500 } as unknown as Record<string, unknown>,
    amountDueCents: 10500,
    currency: "usd",
    expiresAt: new Date(Date.now() + QUOTATION_TTL_MS),
    ...patch,
  });
}

describe("quotation authority", () => {
  it("validity window is five minutes", () => {
    expect(QUOTATION_TTL_MS).toBe(5 * 60 * 1000);
  });

  it("accepts a fresh quotation belonging to the caller", async () => {
    const id = `qt_ok_${SUITE}`;
    await insertQuotation(id, USER_A);
    const v = await validateQuotation(id, USER_A);
    expect(v.ok).toBe(true);
  });

  it("rejects an EXPIRED quotation (customer must re-confirm a refreshed amount)", async () => {
    const id = `qt_exp_${SUITE}`;
    await insertQuotation(id, USER_A, { expiresAt: new Date(Date.now() - 1000) });
    const v = await validateQuotation(id, USER_A);
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.code).toBe("quotation_expired");
  });

  it("rejects a CROSS-ACCOUNT quotation", async () => {
    const id = `qt_cross_${SUITE}`;
    await insertQuotation(id, USER_A);
    const v = await validateQuotation(id, USER_B);
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.code).toBe("quotation_forbidden");
  });

  it("rejects a REUSED quotation (duplicate confirmation)", async () => {
    const id = `qt_used_${SUITE}`;
    await insertQuotation(id, USER_A);
    expect(await consumeQuotation(id, "op_1")).toBe(true);
    expect(await consumeQuotation(id, "op_1")).toBe(false); // second consume loses
    const v = await validateQuotation(id, USER_A);
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.code).toBe("quotation_consumed");
  });

  it("rejects an unknown quotation", async () => {
    const v = await validateQuotation(`qt_missing_${SUITE}`, USER_A);
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.code).toBe("quotation_not_found");
  });
});

describe("authoritative settlement detection", () => {
  it("never treats a missing/undefined amount as a successful zero-dollar payment", () => {
    expect(invoiceIsSettled(null)).toBe(false);
    expect(invoiceIsSettled({})).toBe(false);
    expect(invoiceIsSettled({ status: "open", amount_due: 10500 })).toBe(false);
    expect(invoiceIsSettled({ status: "draft" })).toBe(false);
    expect(invoiceIsSettled({ amount_paid: 0 })).toBe(false); // amount alone is not settlement
  });

  it("accepts a genuinely settled invoice, including a fully credited $0 invoice", () => {
    expect(invoiceIsSettled({ status: "paid", amount_due: 10500, amount_paid: 10500 })).toBe(true);
    expect(invoiceIsSettled({ status: "paid", amount_due: 0, amount_paid: 0, total: 0 })).toBe(true);
    expect(invoiceIsSettled({ paid: true, status: "paid" })).toBe(true);
  });

  it("a preview with no amount_due is flagged non-authoritative and never reported as $0", () => {
    const summary = summariseInvoicePreview(
      { lines: { data: [{ proration: true, amount: -1200 }] } } as never,
      {
        prorationDate: Math.floor(MIDPOINT.getTime() / 1000),
        currency: "usd",
        currentPlan: "starter",
        targetPlan: "growth",
        currentRecurringCents: 3900,
        newRecurringCents: 24900,
        periodStart: Math.floor(PERIOD_START.getTime() / 1000),
        periodEnd: Math.floor(PERIOD_END.getTime() / 1000),
      },
    );
    expect(summary.amountsAuthoritative).toBe(false);
    expect(Number.isNaN(summary.dueTodayCents)).toBe(true);
    expect(summary.dueTodayCents).not.toBe(0);
  });
});

describe("proration line parsing (both Stripe shapes)", () => {
  it("recognises top-level and nested proration indicators", () => {
    expect(isProrationLine({ proration: true, amount: 100 })).toBe(true);
    expect(isProrationLine({ parent: { subscription_item_details: { proration: true } }, amount: 100 })).toBe(true);
    expect(isProrationLine({ parent: { invoice_item_details: { proration: true } }, amount: 100 })).toBe(true);
    expect(isProrationLine({ parent: { subscription_item_details: { proration: false } } })).toBe(false);
    expect(isProrationLine({ proration: false })).toBe(false);
    expect(isProrationLine(null)).toBe(false);
  });

  it("computes credits and charges from nested-shape lines", () => {
    const summary = summariseInvoicePreview(
      {
        amount_due: 10500,
        lines: {
          data: [
            { parent: { subscription_item_details: { proration: true } }, amount: -1200, description: "Unused time" },
            { parent: { subscription_item_details: { proration: true } }, amount: 8900, description: "Remaining time" },
            { proration: false, amount: 24900, description: "Not prorated" },
          ],
        },
      } as never,
      {
        prorationDate: Math.floor(MIDPOINT.getTime() / 1000),
        currency: "usd",
        currentPlan: "starter",
        targetPlan: "growth",
        currentRecurringCents: 3900,
        newRecurringCents: 24900,
        periodStart: Math.floor(PERIOD_START.getTime() / 1000),
        periodEnd: Math.floor(PERIOD_END.getTime() / 1000),
      },
    );
    expect(summary.unusedCreditCents).toBe(1200);
    expect(summary.additionalChargeCents).toBe(8900);
    expect(summary.dueTodayCents).toBe(10500);
    expect(summary.amountsAuthoritative).toBe(true);
    expect(summary.remainingFraction).toBeCloseTo(0.5, 6);
  });

  it("a proration line with a missing amount makes the quote non-authoritative", () => {
    const summary = summariseInvoicePreview(
      { amount_due: 10500, lines: { data: [{ proration: true }] } } as never,
      {
        prorationDate: Math.floor(MIDPOINT.getTime() / 1000),
        currency: "usd",
        currentPlan: "starter",
        targetPlan: "growth",
        currentRecurringCents: 3900,
        newRecurringCents: 24900,
        periodStart: Math.floor(PERIOD_START.getTime() / 1000),
        periodEnd: Math.floor(PERIOD_END.getTime() / 1000),
      },
    );
    expect(summary.amountsAuthoritative).toBe(false);
  });
});

describe("exactly-once application + durable recovery", () => {
  it("applies a paid adjustment once and refuses to apply it twice", async () => {
    const { previousFull, newFull } = await fullAllowanceMaps("starter", "growth");
    const calc = computeProratedAllowances({
      fromPlan: "starter",
      toPlan: "growth",
      fraction: 0.5,
      previousFull,
      newFull,
    });
    const intent = await buildAdjustmentIntent({
      userId: USER_A,
      quotationId: `qt_x_${SUITE}`,
      fromPlan: "starter",
      toPlan: "growth",
      periodStart: PERIOD_START,
      periodEnd: PERIOD_END,
      effectiveAt: MIDPOINT,
      expectedAmountCents: 10500,
      currency: "usd",
    });
    expect(intent.adjustedAllowances["video_seconds"].adjusted).toBeCloseTo(435, 6);

    const operationId = `op_idem_${SUITE}`;
    await persistAdjustmentIntent({
      operationId,
      userId: USER_A,
      stripeCustomerId: `cus_${USER_A}`,
      subscriptionId: `sub_a_${SUITE}`,
      subscriptionItemId: "si_1",
      fromPlan: "starter",
      toPlan: "growth",
      fromPriceId: "price_starter",
      toPriceId: "price_growth",
      quotationId: `qt_x_${SUITE}`,
      intent,
      amountPreviewed: 10500,
      currency: "usd",
    });

    const first = await applyAdjustmentEntitlements(operationId);
    expect(first.applied).toBe(true);
    expect(first.alreadyApplied).toBe(false);

    // A replay (duplicate webhook / worker retry) must be a no-op.
    const second = await applyAdjustmentEntitlements(operationId);
    expect(second.alreadyApplied).toBe(true);

    const [wallet] = await db.select().from(videoWalletsTable).where(eq(videoWalletsTable.userId, USER_A));
    expect(wallet.monthlyVideoSeconds).toBe(435); // prorated, not 750
    expect(wallet.monthlySecondsUsed).toBe(90); // consumption preserved
    expect(wallet.purchasedVideoSeconds).toBe(120); // purchased credit preserved
    expect(wallet.purchasedBlueprints).toBe(8);

    const [user] = await db.select().from(usersTable).where(eq(usersTable.id, USER_A));
    expect(user.plan).toBe("growth");

    const [row] = await db
      .select()
      .from(subscriptionAdjustmentsTable)
      .where(eq(subscriptionAdjustmentsTable.operationId, operationId));
    expect(row.status).toBe("applied");
    expect(row.entitlementAppliedAt).not.toBeNull();
  });

  it("recovers an interrupted paid adjustment from Stripe WITHOUT any new charge", async () => {
    const intent = await buildAdjustmentIntent({
      userId: USER_B,
      quotationId: `qt_r_${SUITE}`,
      fromPlan: "starter",
      toPlan: "growth",
      periodStart: PERIOD_START,
      periodEnd: PERIOD_END,
      effectiveAt: MIDPOINT,
      expectedAmountCents: 10500,
      currency: "usd",
    });
    const operationId = `op_recover_${SUITE}`;
    await persistAdjustmentIntent({
      operationId,
      userId: USER_B,
      stripeCustomerId: `cus_b_${SUITE}`,
      subscriptionId: `sub_b_${SUITE}`,
      subscriptionItemId: "si_b",
      fromPlan: "starter",
      toPlan: "growth",
      fromPriceId: "price_starter",
      toPriceId: "price_growth",
      quotationId: `qt_r_${SUITE}`,
      intent,
      amountPreviewed: 10500,
      currency: "usd",
    });

    // Simulate a process that died after Stripe confirmed payment but before
    // the entitlement transaction ran: the row is still 'executing'.
    const [row] = await db
      .select()
      .from(subscriptionAdjustmentsTable)
      .where(eq(subscriptionAdjustmentsTable.operationId, operationId));
    expect(row.status).toBe("executing");

    let chargeCalls = 0;
    // Recovery must pass the SAME strict invoice correlation as settlement, so
    // the fake Stripe supplies full invoice evidence.
    const fakeStripe = {
      subscriptions: {
        retrieve: async () => ({
          id: `sub_b_${SUITE}`,
          status: "active",
          pending_update: null,
          items: { data: [{ id: "si_b", price: { id: "price_growth" } }] },
          latest_invoice: { id: `in_rec_${SUITE}`, status: "paid", paid: true, amount_paid: 10500 },
        }),
        update: async () => { chargeCalls += 1; return {}; },
      },
      invoices: {
        createPreview: async () => { chargeCalls += 1; return {}; },
        retrieve: async () => ({
          id: `in_rec_${SUITE}`,
          status: "paid",
          paid: true,
          customer: `cus_b_${SUITE}`,
          subscription: `sub_b_${SUITE}`,
          currency: "usd",
          billing_reason: "subscription_update",
          amount_paid: 10500,
          lines: {
            data: [
              {
                period: {
                  start: Math.floor(PERIOD_START.getTime() / 1000),
                  end: Math.floor(PERIOD_END.getTime() / 1000),
                },
                price: { id: "price_growth" },
                proration: true,
              },
            ],
          },
        }),
      },
    } as never;

    const outcome = await recoverAdjustment(row, fakeStripe);
    expect(outcome.outcome).toBe("applied");
    expect(chargeCalls).toBe(0); // recovery never initiates a charge

    const [user] = await db.select().from(usersTable).where(eq(usersTable.id, USER_B));
    expect(user.plan).toBe("growth");
    const [after] = await db
      .select()
      .from(subscriptionAdjustmentsTable)
      .where(eq(subscriptionAdjustmentsTable.operationId, operationId));
    expect(after.status).toBe("applied");
    expect(after.entitlementAppliedAt).not.toBeNull();
  });

  it("retry backoff is bounded and grows", () => {
    expect(backoffMs(1)).toBe(30_000);
    expect(backoffMs(2)).toBe(60_000);
    expect(backoffMs(3)).toBe(120_000);
    expect(backoffMs(20)).toBe(30 * 60 * 1000);
  });
});
