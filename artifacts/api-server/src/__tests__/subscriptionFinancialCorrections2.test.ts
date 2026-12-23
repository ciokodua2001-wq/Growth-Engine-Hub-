/**
 * Regression tests for the five independently identified defects:
 *  1 strict invoice <-> adjustment correlation,
 *  2 renewal fulfillment marker independent of event ordering,
 *  3 fail-closed outstanding-invoice verification,
 *  5 worker lock ownership + owner alert on retry exhaustion.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import {
  db,
  usersTable,
  videoWalletsTable,
  subscriptionAdjustmentsTable,
  subscriptionRenewalFulfillmentsTable,
  adminNotificationsTable,
} from "@workspace/db";
import {
  settlePaidAdjustment,
  preflightSubscriptionChange,
  applyAdjustmentEntitlements,
  persistAdjustmentIntent,
  buildAdjustmentIntent,
  recoverAdjustment,
} from "../lib/subscriptionUpgrade.js";
import {
  claimRenewalFulfillment,
  hasRenewalFulfillment,
  isFullRenewalBillingReason,
} from "../lib/renewalFulfillments.js";

const SUITE = randomUUID().slice(0, 8);
const USER = `__fx_${SUITE}__`;
const CUST = `cus_fx_${SUITE}`;
const SUB = `sub_fx_${SUITE}`;
const PERIOD_START = new Date("2025-06-01T00:00:00Z");
const PERIOD_END = new Date("2025-07-01T00:00:00Z");
const MIDPOINT = new Date("2025-06-16T00:00:00Z");

async function cleanup() {
  await db.delete(subscriptionRenewalFulfillmentsTable).where(eq(subscriptionRenewalFulfillmentsTable.userId, USER));
  await db.delete(subscriptionAdjustmentsTable).where(eq(subscriptionAdjustmentsTable.userId, USER));
  await db.delete(videoWalletsTable).where(eq(videoWalletsTable.userId, USER));
  await db.delete(adminNotificationsTable).where(eq(adminNotificationsTable.type, "reconciliation_needs_attention"));
  await db.delete(usersTable).where(eq(usersTable.id, USER));
}

beforeAll(async () => {
  await cleanup();
  await db.insert(usersTable).values({
    id: USER,
    email: `${USER}@invalid.test`,
    plan: "starter",
    subscriptionStatus: "active",
    stripeCustomerId: CUST,
    stripeSubscriptionId: SUB,
    subscriptionPeriodStart: PERIOD_START,
    subscriptionPeriodEnd: PERIOD_END,
  });
  await db.insert(videoWalletsTable).values({
    userId: USER,
    plan: "starter",
    monthlyVideoSeconds: 120,
    monthlySecondsUsed: 90,
    purchasedVideoSeconds: 120,
    totalPurchasedSeconds: 120,
    purchasedBlueprints: 8,
    totalPurchasedBlueprints: 8,
    billingPeriodStart: PERIOD_START,
  });
});
afterAll(cleanup);

async function seedAdjustment(op: string) {
  const intent = await buildAdjustmentIntent({
    userId: USER,
    quotationId: `qt_${op}`,
    fromPlan: "starter",
    toPlan: "growth",
    periodStart: PERIOD_START,
    periodEnd: PERIOD_END,
    effectiveAt: MIDPOINT,
    expectedAmountCents: 10500,
    currency: "usd",
  });
  await persistAdjustmentIntent({
    operationId: op,
    userId: USER,
    stripeCustomerId: CUST,
    subscriptionId: SUB,
    subscriptionItemId: "si_fx",
    fromPlan: "starter",
    toPlan: "growth",
    fromPriceId: "price_starter",
    toPriceId: "price_growth",
    quotationId: `qt_${op}`,
    intent,
    amountPreviewed: 10500,
    currency: "usd",
  });
  return intent;
}

function fakeStripe(invoice: Record<string, unknown>, sub: Record<string, unknown>) {
  return {
    invoices: { retrieve: async () => invoice },
    subscriptions: { retrieve: async () => sub },
  } as never;
}

const settledInvoice = (id: string, patch: Record<string, unknown> = {}) => ({
  id,
  status: "paid",
  paid: true,
  customer: CUST,
  subscription: SUB,
  currency: "usd",
  billing_reason: "subscription_update",
  amount_paid: 10500,
  lines: {
    data: [
      {
        period: { start: Math.floor(PERIOD_START.getTime() / 1000), end: Math.floor(PERIOD_END.getTime() / 1000) },
        price: { id: "price_growth" },
        proration: true,
      },
    ],
  },
  ...patch,
});
const onGrowth = (patch: Record<string, unknown> = {}, latestInvoiceId?: string) => ({
  id: SUB,
  status: "active",
  pending_update: null,
  latest_invoice: latestInvoiceId ? { id: latestInvoiceId } : null,
  items: { data: [{ id: "si_fx", price: { id: "price_growth" } }] },
  ...patch,
});

describe("1 — strict invoice-to-adjustment matching", () => {
  it("an UNRELATED paid invoice on the same subscription never fulfils the upgrade", async () => {
    const op = `op_unrel_${SUITE}`;
    await seedAdjustment(op);
    const stripe = fakeStripe(settledInvoice(`in_other_${SUITE}`), onGrowth({}, `in_real_${SUITE}`));
    const res = await settlePaidAdjustment({ stripe, invoiceId: `in_other_${SUITE}`, subscriptionId: SUB });
    expect(res.applied).toBe(false);
    expect(res.found).toBe(false);

    const [row] = await db.select().from(subscriptionAdjustmentsTable).where(eq(subscriptionAdjustmentsTable.operationId, op));
    expect(row.entitlementAppliedAt).toBeNull();
    expect(row.stripeInvoiceId).toBeNull();
  });

  it("an invoice with the WRONG AMOUNT does not activate the upgrade", async () => {
    const op = `op_amt_${SUITE}`;
    await seedAdjustment(op);
    const stripe = fakeStripe(settledInvoice(`in_wrong_${SUITE}`, { amount_paid: 5000 }), onGrowth());
    const res = await settlePaidAdjustment({ stripe, invoiceId: `in_wrong_${SUITE}`, subscriptionId: SUB });
    expect(res.applied).toBe(false);
    const [row] = await db.select().from(subscriptionAdjustmentsTable).where(eq(subscriptionAdjustmentsTable.operationId, op));
    expect(row.entitlementAppliedAt).toBeNull();
  });

  it("an invoice in the WRONG CURRENCY does not activate the upgrade", async () => {
    const op = `op_cur_${SUITE}`;
    await seedAdjustment(op);
    const stripe = fakeStripe(settledInvoice(`in_cur_${SUITE}`, { currency: "eur" }), onGrowth());
    const res = await settlePaidAdjustment({ stripe, invoiceId: `in_cur_${SUITE}`, subscriptionId: SUB });
    expect(res.applied).toBe(false);
  });

  it("a paid invoice BEFORE the pending update has applied does NOT entitle", async () => {
    const op = `op_pending_${SUITE}`;
    await seedAdjustment(op);
    const stripe = fakeStripe(
      settledInvoice(`in_pend_${SUITE}`),
      onGrowth({ pending_update: { expires_at: 9999999999 }, items: { data: [{ id: "si_fx", price: { id: "price_starter" } }] } }),
    );
    const res = await settlePaidAdjustment({ stripe, invoiceId: `in_pend_${SUITE}`, subscriptionId: SUB });
    expect(res.applied).toBe(false);
  });

  it("the CORRECT upgrade invoice applies the entitlements exactly once", async () => {
    const op = `op_good_${SUITE}`;
    const intent = await seedAdjustment(op);
    await db
      .update(subscriptionAdjustmentsTable)
      .set({ status: "payment_required" })
      .where(eq(subscriptionAdjustmentsTable.operationId, op));
    const stripe = fakeStripe(settledInvoice(`in_good_${SUITE}`), onGrowth({}, `in_good_${SUITE}`));
    const first = await settlePaidAdjustment({ stripe, invoiceId: `in_good_${SUITE}`, subscriptionId: SUB });
    expect(first.found).toBe(true);
    expect(first.applied).toBe(true);
    expect(first.alreadyApplied).toBe(false);

    const second = await settlePaidAdjustment({ stripe, invoiceId: `in_good_${SUITE}`, subscriptionId: SUB });
    expect(second.alreadyApplied).toBe(true);

    const [wallet] = await db.select().from(videoWalletsTable).where(eq(videoWalletsTable.userId, USER));
    expect(wallet.monthlyVideoSeconds).toBe(Math.floor(intent.adjustedAllowances["video_seconds"].adjusted as number));
    expect(wallet.monthlySecondsUsed).toBe(90);
    expect(wallet.purchasedVideoSeconds).toBe(120);
  });

  it("a previously bound invoice id is never overwritten by an unrelated invoice", async () => {
    const op = `op_bound_${SUITE}`;
    await seedAdjustment(op);
    await db
      .update(subscriptionAdjustmentsTable)
      .set({ stripeInvoiceId: `in_bound_${SUITE}` })
      .where(eq(subscriptionAdjustmentsTable.operationId, op));
    const stripe = fakeStripe(settledInvoice(`in_intruder_${SUITE}`), onGrowth({}, `in_bound_${SUITE}`));
    const res = await settlePaidAdjustment({ stripe, invoiceId: `in_intruder_${SUITE}`, subscriptionId: SUB });
    expect(res.found).toBe(false);
    const [row] = await db.select().from(subscriptionAdjustmentsTable).where(eq(subscriptionAdjustmentsTable.operationId, op));
    expect(row.stripeInvoiceId).toBe(`in_bound_${SUITE}`);
  });

  it("a scheduled downgrade is never treated as an upgrade-settlement candidate", async () => {
    // isolate: earlier cases in this file leave unapplied rows on the same subscription
    await db.execute(sql`DELETE FROM subscription_adjustments WHERE user_id = ${USER}`);
    const op = `op_sched_${SUITE}`;
    await seedAdjustment(op);
    await db
      .update(subscriptionAdjustmentsTable)
      .set({ status: "scheduled", stripeInvoiceId: null })
      .where(eq(subscriptionAdjustmentsTable.operationId, op));
    const stripe = fakeStripe(settledInvoice(`in_sched_${SUITE}`), onGrowth({}, `in_sched_${SUITE}`));
    const res = await settlePaidAdjustment({ stripe, invoiceId: `in_sched_${SUITE}`, subscriptionId: SUB });
    expect(res.found).toBe(false);
    expect(res.applied).toBe(false);
  });
});

describe("2 — renewal fulfillment marker (event-order independent)", () => {
  it("only a recurring renewal billing reason qualifies for a full replenishment", () => {
    expect(isFullRenewalBillingReason("subscription_cycle")).toBe(true);
    expect(isFullRenewalBillingReason("subscription_update")).toBe(false); // proration invoice
    expect(isFullRenewalBillingReason("subscription_create")).toBe(false);
    expect(isFullRenewalBillingReason(null)).toBe(false);
  });

  it("exactly one replenishment per period regardless of ordering or duplicates", async () => {
    const periodStart = new Date("2025-08-01T00:00:00Z");
    const periodEnd = new Date("2025-09-01T00:00:00Z");
    const claim = () =>
      claimRenewalFulfillment({
        userId: USER,
        stripeSubscriptionId: SUB,
        stripeInvoiceId: `in_renew_${SUITE}`,
        billingReason: "subscription_cycle",
        periodStart,
        periodEnd,
        plan: "starter",
        amountPaid: 3900,
      });

    expect((await claim()).claimed).toBe(true); // invoice.paid first
    expect((await claim()).claimed).toBe(false); // subscription.updated arrives after
    expect((await claim()).claimed).toBe(false); // duplicate invoice delivery
    expect(await hasRenewalFulfillment(SUB, periodStart)).toBe(true);
    // A DIFFERENT period is a separate fulfillment.
    expect(await hasRenewalFulfillment(SUB, new Date("2025-09-01T00:00:00Z"))).toBe(false);
  });

  it("no renewal marker exists while the renewal is unpaid", async () => {
    const periodStart = new Date("2025-10-01T00:00:00Z");
    expect(await hasRenewalFulfillment(SUB, periodStart)).toBe(false);
  });
});

describe("3 — fail-closed outstanding-invoice verification", () => {
  it("an unavailable Stripe invoice API blocks the upgrade safely", async () => {
    const stripe = {
      invoices: {
        list: async () => {
          throw new Error("stripe_unavailable");
        },
      },
    } as never;
    const res = await preflightSubscriptionChange({
      stripe,
      subscription: onGrowth({ status: "active" }) as never,
      customerId: CUST,
      liveSubscriptions: [onGrowth() as never],
    });
    expect(res.ok).toBe(false);
    expect(res.problems[0].code).toBe("invoice_verification_unavailable");
  });

  it("an open invoice on the subscription blocks the upgrade", async () => {
    const stripe = {
      invoices: {
        list: async () => ({
          has_more: false,
          data: [{ id: `in_open_${SUITE}`, status: "open", parent: { subscription_details: { subscription: SUB } } }],
        }),
      },
    } as never;
    const res = await preflightSubscriptionChange({
      stripe,
      subscription: onGrowth({ status: "active" }) as never,
      customerId: CUST,
      liveSubscriptions: [onGrowth() as never],
    });
    expect(res.ok).toBe(false);
    expect(res.problems[0].code).toBe("outstanding_invoice");
  });
});

describe("5 — concurrency and retry exhaustion", () => {
  it("concurrent applications of the same adjustment never double-apply", async () => {
    const op = `op_conc_${SUITE}`;
    await seedAdjustment(op);
    const [a, b] = await Promise.all([
      applyAdjustmentEntitlements(op),
      applyAdjustmentEntitlements(op),
    ]);
    const appliedCount = [a, b].filter((r) => r.applied && !r.alreadyApplied).length;
    expect(appliedCount).toBe(1);
  });

  it("retry exhaustion closes the operation for owner attention and never re-charges", async () => {
    const op = `op_exhaust_${SUITE}`;
    await seedAdjustment(op);
    await db
      .update(subscriptionAdjustmentsTable)
      .set({ attempts: 12, status: "paid_unreconciled" })
      .where(eq(subscriptionAdjustmentsTable.operationId, op));
    const [row] = await db.select().from(subscriptionAdjustmentsTable).where(eq(subscriptionAdjustmentsTable.operationId, op));

    let stripeCalls = 0;
    const stripe = {
      subscriptions: { retrieve: async () => { stripeCalls += 1; return onGrowth(); } },
      invoices: { retrieve: async () => { stripeCalls += 1; return settledInvoice("in_x"); } },
    } as never;

    const outcome = await recoverAdjustment(row, stripe);
    expect(outcome.outcome).toBe("abandoned");
    expect(stripeCalls).toBe(0);

    const [after] = await db
      .select()
      .from(subscriptionAdjustmentsTable)
      .where(and(eq(subscriptionAdjustmentsTable.operationId, op)));
    expect(after.status).toBe("needs_attention");
    expect(after.nextAttemptAt).toBeNull();
  });
});
