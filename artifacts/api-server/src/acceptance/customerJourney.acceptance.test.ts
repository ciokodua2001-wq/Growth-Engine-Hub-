/**
 * APPLICATION-LINKED CUSTOMER JOURNEY (acceptance harness).
 *
 * SAFEGUARDS
 *  - Never runs unless GF_ACCEPTANCE=1 (so normal suites never touch Stripe).
 *  - Requires a TEST-mode Stripe key (sk_test_...) and refuses anything else.
 *  - Only ever creates its own synthetic user/project/Stripe objects; it never
 *    touches the owner account or any existing customer.
 *  - No credentials are stored here: the key comes from the environment.
 *
 * Run on DEV:  GF_ACCEPTANCE=1 STRIPE_SECRET_KEY=sk_test_... \
 *   corepack pnpm exec vitest run src/acceptance/customerJourney.acceptance.ts
 */
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db, usersTable, projectsTable, videoWalletsTable } from "@workspace/db";
import { syncUserEntitlementFromSubscription } from "../lib/subscriptionManagement.js";
import {
  getOrCreateWallet, deductVideoSeconds, creditPurchasedSeconds,
} from "../lib/videoWallet.js";
import {
  buildAdjustmentIntent, persistAdjustmentIntent, settlePaidAdjustment,
} from "../lib/subscriptionUpgrade.js";
import { fulfilRenewal } from "../lib/renewalFulfillments.js";
import * as videoConfig from "../lib/videoConfig.js";

/**
 * Commercial pricing comes from the AUTHORITATIVE production bundle catalogue,
 * never from literals in the harness. (A previous harness revision charged
 * 4500 cents while crediting the 120s/8-blueprint Starter Boost bundle - that
 * transaction is preserved as historical evidence and is NOT rewritten here.)
 */
type Bundle = { label: string; seconds: number; blueprints: number; priceUsd: number };
const CATALOGUE: Bundle[] = Object.values(videoConfig as Record<string, unknown>)
  .flatMap((v) => (Array.isArray(v) ? v : []))
  .filter((b): b is Bundle =>
    !!b && typeof (b as Bundle).label === "string" &&
    typeof (b as Bundle).seconds === "number" && typeof (b as Bundle).priceUsd === "number");
const bundleFor = (label: string): Bundle => {
  const b = CATALOGUE.find((x) => x.label === label);
  if (!b) throw new Error(`bundle not in production catalogue: ${label}`);
  return b;
};

const ENABLED = process.env.GF_ACCEPTANCE === "1";
const KEY = process.env.STRIPE_SECRET_KEY ?? "";
if (ENABLED && !KEY.startsWith("sk_test_")) throw new Error("REFUSING: acceptance needs a test-mode Stripe key");

const P = {
  starter: "price_1UAy0vGfF1AjsQ4BqYH40Int",   // $39
  growth: "price_1UAy0wGfF1AjsQ4BHkazSQoN",    // $249
};

async function api(method: string, path: string, form?: Record<string, string>) {
  const body = form ? new URLSearchParams(form).toString() : undefined;
  const res = await fetch(`https://api.stripe.com/v1/${path}`, {
    method,
    headers: {
      Authorization: `Basic ${Buffer.from(`${KEY}:`).toString("base64")}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body,
  });
  const json = (await res.json()) as any;
  if (json.error) throw new Error(`stripe ${path}: ${json.error.message}`);
  return json;
}
const waitReady = async (clock: string) => {
  for (let i = 0; i < 25; i++) {
    const c = await api("GET", `test_helpers/test_clocks/${clock}`);
    if (c.status === "ready") return c;
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error("clock never became ready");
};
const balances = async (userId: string) => {
  const w = await getOrCreateWallet(userId);
  return {
    seconds: w.totalRemaining,
    included: w.monthlySecondsRemaining,
    purchasedSeconds: w.purchasedSecondsRemaining,
    purchasedBlueprints: w.purchasedBlueprints,
    raw: w,
  };
};

describe.skipIf(!ENABLED)("application-linked customer journey", () => {
  it("trial -> Starter -> usage -> purchase -> midpoint Growth upgrade -> renewal", async () => {
    const tag = randomUUID().slice(0, 8);
    const userId = `acc_${tag}`;
    const now = Math.floor(Date.now() / 1000);

    // 1-3. Stripe Sandbox identity + Starter subscription on a Test Clock
    const clock = await api("POST", "test_helpers/test_clocks", { name: `gf-journey-${tag}`, frozen_time: String(now) });
    const customer = await api("POST", "customers", {
      name: `Journey ${tag}`, email: `journey+${tag}@invalid.test`,
      test_clock: clock.id, "metadata[gf_acceptance]": "customer_journey",
    });
    const pm = await api("POST", "payment_methods", { type: "card", "card[token]": "tok_visa" });
    await api("POST", `payment_methods/${pm.id}/attach`, { customer: customer.id });
    await api("POST", `customers/${customer.id}`, { "invoice_settings[default_payment_method]": pm.id });
    const sub = await api("POST", "subscriptions", {
      customer: customer.id, "items[0][price]": P.starter, default_payment_method: pm.id,
    });
    const subId = sub.id;
    const itemId = sub.items.data[0].id;
    const p0 = sub.items.data[0].current_period_start as number;
    const p1 = sub.items.data[0].current_period_end as number;

    // 1-2. GrowthForge application account linked to that Stripe identity
    await db.insert(usersTable).values({
      id: userId, email: `journey+${tag}@invalid.test`, plan: "starter",
      subscriptionStatus: "active", stripeCustomerId: customer.id, stripeSubscriptionId: subId,
    });
    const [project] = await db.insert(projectsTable).values({
      ownerId: userId, name: `Journey project ${tag}`, plan: "starter",
    }).returning();

    // 3-6. activation + project inheritance + wallet
    await syncUserEntitlementFromSubscription(userId, sub, "starter", new Date(p0 * 1000));
    let b = await balances(userId);
    console.log("STAGE starter activated:", JSON.stringify(b.raw));
    expect(b.seconds).toBe(120);

    // 7. consume 90 included seconds via mocked generation (real deduction service)
    await deductVideoSeconds(userId, 90, Math.floor(Math.random() * 1e6), project!.id, "acceptance mocked generation");
    b = await balances(userId);
    console.log("STAGE after 90s usage:", JSON.stringify(b.raw));
    expect(b.seconds).toBe(30);

    // 8-9. Starter Boost purchase (real Stripe payment intent, real credit service)
    const boost = bundleFor("Starter Boost");
    expect(boost).toMatchObject({ seconds: 120, blueprints: 8, priceUsd: 19 });
    const pi = await api("POST", "payment_intents", {
      amount: String(Math.round(boost.priceUsd * 100)), currency: "usd",
      customer: customer.id, payment_method: pm.id,
      confirm: "true", "automatic_payment_methods[enabled]": "true", "automatic_payment_methods[allow_redirects]": "never",
    });
    await creditPurchasedSeconds(userId, boost.seconds, `cs_accept_${tag}`, boost.priceUsd, "starter", boost.blueprints);
    b = await balances(userId);
    console.log("STAGE after Starter Boost:", JSON.stringify(b.raw), "pi:", pi.id);
    expect(b.seconds).toBe(150);
    expect(b.purchasedBlueprints).toBe(8);

    // 10-13. midpoint Growth upgrade: real Stripe proration + real app settlement
    const mid = p0 + Math.floor((p1 - p0) / 2);
    await api("POST", `test_helpers/test_clocks/${clock.id}/advance`, { frozen_time: String(mid) });
    await waitReady(clock.id);
    const up = await api("POST", `subscriptions/${subId}`, {
      "items[0][id]": itemId, "items[0][price]": P.growth,
      proration_behavior: "always_invoice", payment_behavior: "pending_if_incomplete",
      proration_date: String(mid), "expand[]": "latest_invoice",
    });
    const invoice = up.latest_invoice;

    const operationId = `acc_up_${tag}`;
    const intent = await buildAdjustmentIntent({
      userId, quotationId: `acc_qt_${tag}`, fromPlan: "starter", toPlan: "growth",
      periodStart: new Date(p0 * 1000), periodEnd: new Date(p1 * 1000),
      effectiveAt: new Date(mid * 1000), expectedAmountCents: invoice.amount_due, currency: "usd",
    });
    await persistAdjustmentIntent({
      operationId, userId, stripeCustomerId: customer.id, subscriptionId: subId,
      subscriptionItemId: itemId, fromPlan: "starter", toPlan: "growth",
      fromPriceId: P.starter, toPriceId: P.growth, quotationId: `acc_qt_${tag}`,
      intent, amountPreviewed: invoice.amount_due, currency: "usd",
    });
    const settled = await settlePaidAdjustment({
      stripe: {
        invoices: { retrieve: async () => invoice },
        subscriptions: { retrieve: async () => up },
      } as never,
      invoiceId: invoice.id, subscriptionId: subId, expectedOperationId: operationId,
    });
    console.log("STAGE upgrade invoice:", invoice.id, invoice.status, "amount_paid:", invoice.amount_paid, settled);
    expect(settled.applied).toBe(true);
    expect(invoice.amount_paid).toBe(10500);

    b = await balances(userId);
    console.log("STAGE after midpoint upgrade:", JSON.stringify(b.raw));
    expect(b.seconds).toBe(465);

    // 17-18. additional blueprint + mocked 15-second render
    await deductVideoSeconds(userId, 15, Math.floor(Math.random() * 1e6), project!.id, "acceptance mocked render");
    b = await balances(userId);
    console.log("STAGE after render:", JSON.stringify(b.raw));
    expect(b.seconds).toBe(450);

    // 19-20. Growth renewal ($249) fulfilled by the app's renewal service
    const renewalInvoice = await api("POST", "invoices", {
      customer: customer.id, subscription: subId, auto_advance: "true",
    });
    const paid = await api("POST", `invoices/${renewalInvoice.id}/pay`);
    const fulfilled = await fulfilRenewal({
      userId, stripeSubscriptionId: subId, stripeInvoiceId: paid.id,
      billingReason: "subscription_cycle", periodStart: new Date(p1 * 1000),
      periodEnd: new Date((p1 + (p1 - p0)) * 1000), plan: "growth",
      monthlySecondsAlloc: 750, amountPaid: paid.amount_paid,
    });
    b = await balances(userId);
    console.log("STAGE after renewal:", JSON.stringify(b.raw), JSON.stringify(fulfilled));
    expect(fulfilled.fulfilled).toBe(true);
    expect(b.seconds).toBe(870);

    console.log("EVIDENCE", JSON.stringify({
      userId, customer: customer.id, subscription: subId, starterInvoice: sub.latest_invoice ?? null,
      upgradeInvoice: invoice.id, upgradePaid: invoice.amount_paid, renewalInvoice: paid.id,
      renewalPaid: paid.amount_paid, clock: clock.id,
    }));
  }, 240000);
});
