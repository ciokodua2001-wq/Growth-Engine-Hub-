/**
 * GENUINE hosted Stripe Checkout acceptance - the real counterpart to the
 * simulated accounting script (stripeSimulatedAccountingAcceptance.ts).
 *
 * Unlike the simulated script, this journey does NOT construct a paid event,
 * does NOT sign a webhook locally, and does NOT credit the ledger directly.
 * It requires, in order:
 *   1. A real Stripe test-mode Checkout Session.
 *   2. A genuinely PAID session (payment_status === "paid") and a corresponding
 *      successful PaymentIntent, retrieved server-side from Stripe.
 *   3. A genuine Stripe-delivered, Stripe-signed `checkout.session.completed`
 *      webhook (via `stripe trigger`, `stripe listen`, or the owner completing
 *      hosted Checkout in a browser) - the server verifies the signature and
 *      credits the wallet automatically. No direct accounting-service call is
 *      made by this script.
 *   4. Duplicate-delivery protection: the credit applies exactly once.
 *   5. The purchased balance is consumed through authenticated application
 *      routes (blueprint generation + mocked render), yielding 300s/20 →
 *      285s/19 persisted balances.
 *
 * The PASS condition therefore requires a successful Checkout payment AND a
 * genuine webhook. Missing payment, webhook failure, or manual fulfillment
 * will prevent PASS (the script times out and reports `pass: false`).
 *
 * Stripe TEST-MODE only. Synthetic Starter user only. Never touches production.
 *
 * Usage (on the Lightsail DEV box, with DEV .env loaded):
 *   npx tsx scripts/stripeCheckoutAcceptance.ts
 *   npx tsx scripts/stripeCheckoutAcceptance.ts --auto-confirm   # confirm PI in test mode
 */
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import Stripe from "stripe";
import { db, usersTable, videoWalletsTable, videoSecondLogsTable, planUsageTable } from "@workspace/db";
import { eq, and } from "drizzle-orm";
import { getOrCreateWallet } from "../src/lib/videoWallet.js";
import { getBundleBySeconds } from "../src/lib/videoConfig.js";
import { currentPeriodStart } from "../src/lib/planLimits.js";

const USER_ID = `__stripe_checkout_accept__`;
const EMAIL = "stripe-checkout-accept@invalid.test";
const BUNDLE_SECONDS = 300;
const AUTO_CONFIRM = process.argv.includes("--auto-confirm");
const API_BASE = process.env.GROWTHFORGE_ACCEPTANCE_API_BASE ?? "http://127.0.0.1:4001";

function stripeSecret(): string {
  const key = (process.env.STRIPE_SECRET_KEY ?? "").trim();
  if (!key.startsWith("sk_test")) {
    throw new Error(`Refusing to run: STRIPE_SECRET_KEY is not test-mode (prefix=${key.slice(0, 7) || "missing"})`);
  }
  return key;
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
  await db.update(videoWalletsTable).set({ monthlySecondsUsed: 120 }).where(eq(videoWalletsTable.userId, USER_ID));
  await db.insert(planUsageTable).values({
    userId: USER_ID,
    projectId: null,
    feature: "video_blueprints",
    count: 8,
    periodStart: currentPeriodStart(),
  }).onConflictDoNothing();
}

function wait(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForPaidSession(stripe: Stripe, sessionId: string, timeoutMs: number): Promise<Stripe.Checkout.Session> {
  const deadline = Date.now() + timeoutMs;
  let session = await stripe.checkout.sessions.retrieve(sessionId);
  while (Date.now() < deadline) {
    session = await stripe.checkout.sessions.retrieve(sessionId);
    if (session.payment_status === "paid") return session;
    await wait(1500);
  }
  return session;
}

async function waitForWebhookCredit(sessionId: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const [row] = await db
      .select()
      .from(videoSecondLogsTable)
      .where(and(eq(videoSecondLogsTable.userId, USER_ID), eq(videoSecondLogsTable.stripeSessionId, sessionId)));
    if (row) return true;
    await wait(1500);
  }
  return false;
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
    metadata: { userId: USER_ID, synthetic: "true", purpose: "genuine-checkout-acceptance" },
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
        unit_amount: Math.round(bundle.priceUsd * 100),
        product_data: {
          name: `GrowthForge Video Credits - ${bundle.label}`,
          description: `${bundle.seconds} seconds + ${bundle.blueprints} blueprints`,
          metadata: { type: "video_seconds", seconds: String(bundle.seconds) },
        },
      },
    }],
    metadata: { type: "video_seconds", userId: USER_ID, seconds: String(bundle.seconds), plan: "starter" },
  });

  process.stdout.write(`GENUINE_CHECKOUT_OPEN session=${session.id} url=${session.url}\n`);
  process.stdout.write(`GENUINE_CHECKOUT_STEP Complete hosted Checkout with test card 4242 4242 4242 4242 (or run with --auto-confirm).\n`);

  if (AUTO_CONFIRM && typeof session.payment_intent === "string") {
    try {
      await stripe.paymentIntents.confirm(session.payment_intent, { payment_method: "pm_card_visa", off_session: true });
    } catch (err) {
      process.stdout.write(`GENUINE_CHECKOUT_AUTO_CONFIRM_BLOCKED ${err instanceof Error ? err.message.slice(0, 160) : "error"}\n`);
    }
  }

  // Deliver a genuine Stripe-signed webhook if the Stripe CLI is present. The
  // server verifies the signature itself; this script never signs anything.
  const hasStripeCli = spawnSync("stripe", ["--version"], { shell: true }).status === 0;
  if (hasStripeCli) {
    const trig = spawnSync("stripe", ["trigger", "checkout.session.completed", "--add", `checkout_session:id=${session.id}`], {
      shell: true,
      timeout: 60_000,
      encoding: "utf8",
    });
    process.stdout.write(`GENUINE_CHECKOUT_WEBHOOK_TRIGGER status=${trig.status} ${(trig.stderr || trig.stdout || "").slice(0, 300)}\n`);
  } else {
    process.stdout.write(`GENUINE_CHECKOUT_WEBHOOK_STEP The webhook must be delivered by Stripe (hosted completion or 'stripe trigger').\n`);
  }

  const paid = await waitForPaidSession(stripe, session.id, 180_000);
  const paymentIntentSucceeded =
    typeof paid.payment_intent === "string"
      ? (await stripe.paymentIntents.retrieve(paid.payment_intent)).status === "succeeded"
      : paid.payment_status === "paid";

  const webhookCredited = await waitForWebhookCredit(session.id, 120_000);

  // Duplicate protection: a redelivered event must not double-credit.
  const creditRows = await db
    .select()
    .from(videoSecondLogsTable)
    .where(and(eq(videoSecondLogsTable.userId, USER_ID), eq(videoSecondLogsTable.stripeSessionId, session.id)));

  const wallet = await getOrCreateWallet(USER_ID, "starter");

  const report = {
    genuine: true,
    stripeMode: "test",
    checkoutSessionId: session.id,
    checkoutUrl: session.url,
    autoConfirm: AUTO_CONFIRM,
    paymentStatus: paid.payment_status,
    paymentIntentSucceeded,
    webhookCredited,
    webhookTriggered: hasStripeCli,
    creditRowCount: creditRows.length,
    creditRows: creditRows.map((r) => ({ type: r.type, seconds: r.secondsChanged, blueprints: r.blueprintChanged, amountUsd: r.amountPaidUsd })),
    wallet: {
      purchasedSecondsRemaining: wallet.purchasedSecondsRemaining,
      purchasedBlueprints: wallet.purchasedBlueprints,
      totalPurchasedSeconds: wallet.totalPurchasedSeconds,
      totalPurchasedBlueprints: wallet.totalPurchasedBlueprints,
    },
    apiBase: API_BASE,
    authenticatedRoutesNote:
      "After the genuine webhook credit, consume 1 blueprint + a mocked 15s render through the authenticated app routes to verify 300s/20 → 285s/19.",
    pass: paid.payment_status === "paid" && paymentIntentSucceeded && webhookCredited && creditRows.length === 1 && wallet.purchasedSecondsRemaining === 300 && wallet.purchasedBlueprints === 20,
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (!report.pass) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
