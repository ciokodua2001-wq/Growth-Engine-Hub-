/**
 * Billing safety: recovery identity before mutation, durable renewal intent
 * probes, subscription-scoped fulfilled periods.
 */
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  db, usersTable, videoWalletsTable, subscriptionAdjustmentsTable,
  subscriptionRenewalFulfillmentsTable,
} from "@workspace/db";
import { settlePaidAdjustment, buildAdjustmentIntent, persistAdjustmentIntent } from "../lib/subscriptionUpgrade.js";
import { fulfilRenewal, renewalIntentExists, resolveFulfilledPeriodStart } from "../lib/renewalFulfillments.js";

const S = randomUUID().slice(0, 8);
const U = `__rs_${S}__`;
const SUB = `sub_rs_${S}`;
const OLD_SUB = `sub_rs_old_${S}`;
const CUST = `cus_rs_${S}`;
const P0 = new Date("2026-03-01T00:00:00Z");
const P1 = new Date("2026-04-01T00:00:00Z");

async function seed(op: string) {
  const intent = await buildAdjustmentIntent({
    userId: U, quotationId: `q_${op}`, fromPlan: "starter", toPlan: "growth",
    periodStart: P0, periodEnd: P1, effectiveAt: P0, expectedAmountCents: 10500, currency: "usd",
  });
  await persistAdjustmentIntent({
    operationId: op, userId: U, stripeCustomerId: CUST, subscriptionId: SUB,
    subscriptionItemId: "si_rs", fromPlan: "starter", toPlan: "growth",
    fromPriceId: "price_starter", toPriceId: "price_growth", quotationId: `q_${op}`,
    intent, amountPreviewed: 10500, currency: "usd",
  });
}

const inv = (id: string) => ({
  id, status: "paid", paid: true, customer: CUST, subscription: SUB, currency: "usd",
  billing_reason: "subscription_update", amount_paid: 10500,
  lines: { data: [{ period: { start: Math.floor(P0.getTime() / 1000), end: Math.floor(P1.getTime() / 1000) },
    price: { id: "price_growth" }, proration: true }] },
});
const sub = (latest: string) => ({
  id: SUB, status: "active", pending_update: null, latest_invoice: { id: latest },
  items: { data: [{ id: "si_rs", price: { id: "price_growth" } }] },
});

describe("recovery identity gate", () => {
  it("refuses to apply when the invoice belongs to a different operation", async () => {
    await db.delete(subscriptionAdjustmentsTable).where(eq(subscriptionAdjustmentsTable.userId, U));
    await db.delete(videoWalletsTable).where(eq(videoWalletsTable.userId, U));
    await db.delete(usersTable).where(eq(usersTable.id, U));
    await db.insert(usersTable).values({ id: U, email: `${U}@invalid.test`, plan: "starter",
      subscriptionStatus: "active", stripeSubscriptionId: SUB, stripeCustomerId: CUST });
    await db.insert(videoWalletsTable).values({ userId: U, plan: "starter", monthlyVideoSeconds: 120,
      monthlySecondsUsed: 0, purchasedVideoSeconds: 0, totalPurchasedSeconds: 0 });

    const newer = `op_new_${S}`;
    await seed(newer);
    const stripe = { invoices: { retrieve: async () => inv(`in_${S}`) },
      subscriptions: { retrieve: async () => sub(`in_${S}`) } } as never;

    const res = await settlePaidAdjustment({ stripe, invoiceId: `in_${S}`, subscriptionId: SUB,
      expectedOperationId: `op_old_${S}` });
    expect(res.applied).toBe(false);
    expect(res.reason).toBe("operation_identity_mismatch");

    const [row] = await db.select().from(subscriptionAdjustmentsTable)
      .where(eq(subscriptionAdjustmentsTable.operationId, newer));
    expect(row.entitlementAppliedAt).toBeNull();
    expect(row.stripeInvoiceId).toBeNull();
    const [w] = await db.select().from(videoWalletsTable).where(eq(videoWalletsTable.userId, U));
    expect(w.monthlyVideoSeconds).toBe(120);
  });
});

describe("durable renewal intent probes", () => {
  it("reports no durable intent when the obligation cannot be persisted (outage shape)", async () => {
    const start = new Date("2026-05-01T00:00:00Z");
    const res = await fulfilRenewal({
      userId: `__missing_${S}__`, stripeSubscriptionId: `sub_missing_${S}`,
      stripeInvoiceId: `in_missing_${S}`, billingReason: "subscription_cycle",
      periodStart: start, periodEnd: new Date("2026-06-01T00:00:00Z"),
      plan: "growth", monthlySecondsAlloc: 750, amountPaid: 24900,
    });
    expect(res.fulfilled).toBe(false);
    expect(await renewalIntentExists(`sub_missing_${S}`, start)).toBe(false);
  });

  it("reports a durable intent once the obligation is recorded", async () => {
    const start = new Date("2026-04-01T00:00:00Z");
    await fulfilRenewal({
      userId: U, stripeSubscriptionId: SUB, stripeInvoiceId: `in_rs_${S}`,
      billingReason: "subscription_cycle", periodStart: start,
      periodEnd: new Date("2026-05-01T00:00:00Z"), plan: "growth",
      monthlySecondsAlloc: 750, amountPaid: 24900,
    });
    expect(await renewalIntentExists(SUB, start)).toBe(true);
  });
});

describe("fulfilled period scoping", () => {
  it("ignores a fulfilled marker belonging to a historical subscription", async () => {
    await db.insert(subscriptionRenewalFulfillmentsTable).values({
      userId: U, stripeSubscriptionId: OLD_SUB, stripeInvoiceId: `in_old_${S}`,
      billingReason: "subscription_cycle", periodStart: new Date("2030-01-01T00:00:00Z"),
      plan: "growth", status: "fulfilled",
    });
    const period = await resolveFulfilledPeriodStart(U);
    expect(period.getUTCFullYear()).toBeLessThan(2030);
  });
});
