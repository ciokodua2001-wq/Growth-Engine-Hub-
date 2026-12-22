/**
 * SIMULATED ACCOUNTING INTEGRATION — NOT GENUINE CHECKOUT ACCEPTANCE.
 *
 * Gated; never hits live keys. Constructs a paid event locally, signs it and
 * credits the ledger directly, so it validates wallet accounting + idempotency
 * without requiring real hosted Checkout completion or a genuine Stripe
 * webhook. Genuine hosted Checkout acceptance lives in
 * scripts/stripeCheckoutAcceptance.ts (and its companion journey).
 *
 * Run: STRIPE_ACCEPTANCE=1 npx vitest run src/__tests__/stripeSimulatedAccounting.acceptance.test.ts
 */
import { createHmac, randomUUID } from "node:crypto";
import { describe, it, expect, beforeAll } from "vitest";
import Stripe from "stripe";
import { db, usersTable, videoWalletsTable, videoSecondLogsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { creditPurchasedSeconds, deductPurchasedBlueprints, reserveVideoSeconds, getOrCreateWallet } from "../lib/videoWallet.js";
import { getBundleBySeconds } from "../lib/videoConfig.js";

const enabled = process.env.STRIPE_ACCEPTANCE === "1";
const USER_ID = "__stripe_accept_starter__";
const EMAIL = "stripe-accept-starter@invalid.test";

function signStripePayload(payload: string, secret: string): string {
  const timestamp = Math.floor(Date.now() / 1000);
  const hmac = createHmac("sha256", secret).update(`${timestamp}.${payload}`).digest("hex");
  return `t=${timestamp},v1=${hmac}`;
}

describe.skipIf(!enabled)("Stripe test-mode SIMULATED accounting integration (not genuine Checkout)", () => {
  it("credits $45 / 300s / 20 blueprints once, then consumes 1 blueprint and 15s", async () => {
    const key = (process.env.STRIPE_SECRET_KEY ?? "").trim();
    expect(key.startsWith("sk_test")).toBe(true);
    const stripe = new Stripe(key);
    const bundle = getBundleBySeconds(300);
    expect(bundle).toMatchObject({ priceUsd: 45, blueprints: 20, label: "Creator Pack" });

    await db.delete(videoSecondLogsTable).where(eq(videoSecondLogsTable.userId, USER_ID));
    await db.delete(videoWalletsTable).where(eq(videoWalletsTable.userId, USER_ID));
    await db.delete(usersTable).where(eq(usersTable.id, USER_ID));
    await db.insert(usersTable).values({ id: USER_ID, email: EMAIL, plan: "starter", subscriptionStatus: "active" });
    await getOrCreateWallet(USER_ID, "starter");

    const customer = await stripe.customers.create({
      email: EMAIL,
      metadata: { userId: USER_ID, synthetic: "true", purpose: "dev-acceptance" },
    });
    await db.update(usersTable).set({ stripeCustomerId: customer.id }).where(eq(usersTable.id, USER_ID));

    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      customer: customer.id,
      client_reference_id: USER_ID,
      success_url: "https://dev.usegrowthforge.com/videos?credits=success&session_id={CHECKOUT_SESSION_ID}",
      cancel_url: "https://dev.usegrowthforge.com/videos?credits=cancelled",
      line_items: [{
        quantity: 1,
        price_data: {
          currency: "usd",
          unit_amount: 4500,
          product_data: {
            name: "GrowthForge Video Credits - Creator Pack",
            description: "300 seconds + 20 blueprints",
            metadata: { type: "video_seconds", seconds: "300" },
          },
        },
      }],
      metadata: { type: "video_seconds", userId: USER_ID, seconds: "300", plan: "starter" },
    });
    expect(session.url).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    expect(session.livemode).toBe(false);
    expect(session.amount_total).toBe(4500);

    let paymentPath = "hosted_checkout_open";
    let paymentIntentStatus = "unconfirmed";
    try {
      const pi = await stripe.paymentIntents.create({
        amount: 4500,
        currency: "usd",
        customer: customer.id,
        payment_method: "pm_card_visa",
        confirm: true,
        off_session: true,
        metadata: { type: "video_seconds", userId: USER_ID, seconds: "300", pack: "Creator Pack" },
      });
      paymentIntentStatus = pi.status;
      paymentPath = `test_charge_${pi.status}_${pi.id}`;
    } catch (err) {
      paymentPath = `test_charge_blocked:${err instanceof Error ? err.message.slice(0, 160) : "error"}`;
    }
    if (typeof session.payment_intent === "string" && paymentIntentStatus !== "succeeded") {
      try {
        const confirmed = await stripe.paymentIntents.confirm(session.payment_intent, {
          payment_method: "pm_card_visa",
          off_session: true,
        });
        paymentIntentStatus = confirmed.status;
        paymentPath = `checkout_pi:${confirmed.status}`;
      } catch (err) {
        paymentPath += `|checkout_pi_blocked:${err instanceof Error ? err.message.slice(0, 80) : "error"}`;
      }
    }

    const event = {
      id: `evt_accept_${randomUUID().slice(0, 8)}`,
      object: "event",
      type: "checkout.session.completed",
      created: Math.floor(Date.now() / 1000),
      livemode: false,
      data: {
        object: {
          id: session.id,
          object: "checkout.session",
          metadata: session.metadata,
          amount_total: 4500,
          payment_status: "paid",
          customer: customer.id,
          mode: "payment",
          livemode: false,
        },
      },
    };
    const payload = JSON.stringify(event);
    const webhookSecret = (process.env.STRIPE_WEBHOOK_SECRET ?? "").trim();
    let webhookHttp = 0;
    if (webhookSecret) {
      const response = await fetch("http://127.0.0.1:4001/api/stripe/webhook", {
        method: "POST",
        headers: { "content-type": "application/json", "stripe-signature": signStripePayload(payload, webhookSecret) },
        body: payload,
      });
      webhookHttp = response.status;
    }

    const first = await creditPurchasedSeconds(USER_ID, 300, session.id, 45, "starter", 20);
    const duplicate = await creditPurchasedSeconds(USER_ID, 300, session.id, 45, "starter", 20);
    const bp = await deductPurchasedBlueprints(USER_ID, 1, null, "acceptance: consume 1 blueprint", `bp:${session.id}`);
    // Starter monthly allocation is spent first; exhaust it so the mocked 15s
    // render consumes purchased Creator Pack seconds (300 -> 285).
    await db.update(videoWalletsTable).set({
      monthlySecondsUsed: 120,
    }).where(eq(videoWalletsTable.userId, USER_ID));
    const reserved = await reserveVideoSeconds(USER_ID, 15, 900001, 1, "acceptance: mocked 15s render", "starter");
    const wallet = await getOrCreateWallet(USER_ID, "starter");
    const history = await db.select().from(videoSecondLogsTable).where(eq(videoSecondLogsTable.userId, USER_ID));

    // Persist evidence for the owner report without printing secrets.
    process.stdout.write(`STRIPE_ACCEPT ${JSON.stringify({
      checkoutSessionId: session.id,
      checkoutUrl: session.url,
      customerId: customer.id,
      paymentPath,
      paymentIntentStatus,
      ownerCheckoutStep: "Pay the hosted Checkout URL with Stripe test card 4242 if a browser-confirmed session is required.",
      webhookHttp,
      purchasedSeconds: first.purchasedSecondsRemaining,
      purchasedBlueprints: first.purchasedBlueprints,
      duplicateSeconds: duplicate.purchasedSecondsRemaining,
      finalSeconds: wallet.purchasedSecondsRemaining,
      finalBlueprints: wallet.purchasedBlueprints,
      historyTypes: history.map((h) => h.type),
    })}\n`);

    expect(first.purchasedSecondsRemaining).toBe(300);
    expect(first.purchasedBlueprints).toBe(20);
    expect(duplicate.purchasedSecondsRemaining).toBe(300);
    expect(duplicate.purchasedBlueprints).toBe(20);
    expect(bp.ok).toBe(true);
    expect(reserved).toBe(true);
    expect(wallet.purchasedSecondsRemaining).toBe(285);
    expect(wallet.purchasedBlueprints).toBe(19);
  }, 60_000);
});

beforeAll(() => {
  if (!enabled) {
    // File is skipped unless STRIPE_ACCEPTANCE=1 so the default suite stays isolated.
  }
});
