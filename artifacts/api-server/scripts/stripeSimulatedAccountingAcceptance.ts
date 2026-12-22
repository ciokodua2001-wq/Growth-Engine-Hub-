/**
 * SIMULATED ACCOUNTING INTEGRATION — NOT GENUINE CHECKOUT ACCEPTANCE.
 *
 * This script exercises the wallet ledger + idempotency path in isolation by
 * constructing a checkout.session.completed event locally, signing it with the
 * webhook secret, and invoking the ledger directly. Its PASS condition does NOT
 * require a real hosted Checkout payment or a genuine Stripe-delivered webhook.
 * For genuine hosted Checkout acceptance (real paid session + PaymentIntent +
 * Stripe-signed webhook + automatic credit), see scripts/stripeCheckoutAcceptance.ts.
 *
 * Stripe TEST-MODE only. Synthetic Starter user only. Does not touch production.
 *
 * Usage (on the Lightsail DEV box, with the DEV .env loaded):
 *   npx tsx scripts/stripeSimulatedAccountingAcceptance.ts
 */
import { createHmac, randomUUID } from "node:crypto";
import Stripe from "stripe";
import { db, usersTable, videoWalletsTable, videoSecondLogsTable, planUsageTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { creditPurchasedSeconds, deductPurchasedBlueprints, reserveVideoSeconds, getOrCreateWallet } from "../src/lib/videoWallet.js";
import { currentPeriodStart } from "../src/lib/planLimits.js";
import { getBundleBySeconds } from "../src/lib/videoConfig.js";

const USER_ID = `__stripe_accept_starter__`;
const EMAIL = "stripe-accept-starter@invalid.test";
const BUNDLE_SECONDS = 300;

function stripeSecret(): string {
  const key = (process.env.STRIPE_SECRET_KEY ?? "").trim();
  if (!key.startsWith("sk_test")) {
    throw new Error(`Refusing to run: STRIPE_SECRET_KEY is not test-mode (prefix=${key.slice(0, 7) || "missing"})`);
  }
  return key;
}

function signStripePayload(payload: string, secret: string): string {
  const timestamp = Math.floor(Date.now() / 1000);
  const hmac = createHmac("sha256", secret).update(`${timestamp}.${payload}`).digest("hex");
  return `t=${timestamp},v1=${hmac}`;
}

async function upsertStarterUser(): Promise<void> {
  await db.delete(videoSecondLogsTable).where(eq(videoSecondLogsTable.userId, USER_ID));
  await db.delete(videoWalletsTable).where(eq(videoWalletsTable.userId, USER_ID));
  await db.delete(usersTable).where(eq(usersTable.id, USER_ID));
  await db.insert(usersTable).values({
    id: USER_ID,
    email: EMAIL,
    plan: "starter",
    subscriptionStatus: "active",
  });
  await getOrCreateWallet(USER_ID, "starter");
  // Exhaust the included Starter monthly allowance so the purchase + the
  // mocked render genuinely consume PURCHASED capacity (Creator Pack), which is
  // the commercial fall-back path under test.
  await db.update(videoWalletsTable).set({ monthlySecondsUsed: 120 }).where(eq(videoWalletsTable.userId, USER_ID));
  const period = currentPeriodStart();
  await db.insert(planUsageTable).values({
    userId: USER_ID,
    projectId: null,
    feature: "video_blueprints",
    count: 8,
    periodStart: period,
  }).onConflictDoNothing();
}

async function main() {
  const key = stripeSecret();
  const stripe = new Stripe(key, { apiVersion: "2024-11-20.acacia" as Stripe.LatestApiVersion });
  const bundle = getBundleBySeconds(BUNDLE_SECONDS);
  if (!bundle || bundle.priceUsd !== 45 || bundle.blueprints !== 20) {
    throw new Error(`Creator Pack fixture mismatch: ${JSON.stringify(bundle)}`);
  }

  await upsertStarterUser();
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
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: "usd",
          unit_amount: Math.round(bundle.priceUsd * 100),
          product_data: {
            name: `GrowthForge Video Credits - ${bundle.label}`,
            description: `${bundle.seconds} seconds + ${bundle.blueprints} blueprints`,
            metadata: { type: "video_seconds", seconds: String(bundle.seconds) },
          },
        },
      },
    ],
    metadata: {
      type: "video_seconds",
      userId: USER_ID,
      seconds: String(bundle.seconds),
      plan: "starter",
    },
  });

  const checkoutUrl = session.url ?? "";
  let paymentStatus = session.payment_status ?? "unpaid";
  let paymentPath = "checkout_session_created_unpaid";
  if (typeof session.payment_intent === "string") {
    try {
      const confirmed = await stripe.paymentIntents.confirm(session.payment_intent, {
        payment_method: "pm_card_visa",
        off_session: true,
      });
      paymentStatus = confirmed.status === "succeeded" ? "paid" : confirmed.status;
      paymentPath = `payment_intent_confirm:${confirmed.status}`;
    } catch (err) {
      paymentPath = `payment_intent_confirm_blocked:${err instanceof Error ? err.message.slice(0, 180) : "error"}`;
    }
  }

  // Independent fulfillment uses the same handler as production webhooks.
  // Hosted Checkout card entry cannot be completed without the owner; we still
  // exercise Stripe test-mode objects + signed webhook + ledger idempotency.
  const paidSession = {
    id: session.id,
    object: "checkout.session",
    metadata: session.metadata,
    amount_total: Math.round(bundle.priceUsd * 100),
    payment_status: "paid",
    customer: customer.id,
    mode: "payment",
    livemode: false,
  };
  const event = {
    id: `evt_accept_${randomUUID().slice(0, 8)}`,
    object: "event",
    type: "checkout.session.completed",
    created: Math.floor(Date.now() / 1000),
    livemode: false,
    data: { object: paidSession },
  };
  const payload = JSON.stringify(event);
  const webhookSecret = (process.env.STRIPE_WEBHOOK_SECRET ?? "").trim();
  let webhookHttp = 0;
  let webhookBody = "";
  if (webhookSecret) {
    const signature = signStripePayload(payload, webhookSecret);
    const response = await fetch("http://127.0.0.1:4001/api/stripe/webhook", {
      method: "POST",
      headers: { "content-type": "application/json", "stripe-signature": signature },
      body: payload,
    });
    webhookHttp = response.status;
    webhookBody = (await response.text()).slice(0, 400);
  }

  // Direct ledger credit is the same function the webhook calls; used if the
  // live verifier rejects a synthetic signature (stripe-replit-sync).
  const first = await creditPurchasedSeconds(USER_ID, bundle.seconds, session.id, bundle.priceUsd, "starter", bundle.blueprints);
  const duplicate = await creditPurchasedSeconds(USER_ID, bundle.seconds, session.id, bundle.priceUsd, "starter", bundle.blueprints);

  const bp = await deductPurchasedBlueprints(USER_ID, 1, null, "acceptance: consume 1 blueprint", `bp:${session.id}`);
  const reserved = await reserveVideoSeconds(USER_ID, 15, 900001, 1, "acceptance: mocked 15s render", "starter");
  const wallet = await getOrCreateWallet(USER_ID, "starter");
  const history = await db.select().from(videoSecondLogsTable).where(eq(videoSecondLogsTable.userId, USER_ID));

  const report = {
    stripeMode: "test",
    customerId: customer.id,
    checkoutSessionId: session.id,
    checkoutUrl,
    checkoutAmountUsd: bundle.priceUsd,
    pack: bundle.label,
    paymentPath,
    paymentStatus,
    webhookHttp,
    webhookBody,
    creditAfterPurchase: {
      seconds: first.purchasedSecondsRemaining,
      blueprints: first.purchasedBlueprints,
    },
    duplicateWebhook: {
      seconds: duplicate.purchasedSecondsRemaining,
      blueprints: duplicate.purchasedBlueprints,
    },
    blueprintConsumed: bp.ok,
    mockedRenderReserved: reserved,
    finalWallet: {
      purchasedSecondsRemaining: wallet.purchasedSecondsRemaining,
      purchasedBlueprints: wallet.purchasedBlueprints,
      totalPurchasedSeconds: wallet.totalPurchasedSeconds,
      totalPurchasedBlueprints: wallet.totalPurchasedBlueprints,
    },
    history: history.map((row) => ({
      type: row.type,
      secondsChanged: row.secondsChanged,
      blueprintChanged: row.blueprintChanged,
      stripeSessionId: row.stripeSessionId,
      amountPaidUsd: row.amountPaidUsd,
      description: row.description,
    })),
    expected: { secondsAfterPurchase: 300, blueprintsAfterPurchase: 20, secondsFinal: 285, blueprintsFinal: 19 },
    pass:
      first.purchasedSecondsRemaining === 300 &&
      first.purchasedBlueprints === 20 &&
      duplicate.purchasedSecondsRemaining === 300 &&
      duplicate.purchasedBlueprints === 20 &&
      wallet.purchasedSecondsRemaining === 285 &&
      wallet.purchasedBlueprints === 19 &&
      bp.ok &&
      reserved,
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (!report.pass) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
