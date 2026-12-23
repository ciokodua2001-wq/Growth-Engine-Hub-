import { getStripeSync, getUncachableStripeClient } from "./stripeClient.js";
import { db } from "@workspace/db";
import { usersTable, adminNotificationsTable } from "@workspace/db";
import { eq, sql } from "drizzle-orm";
import { logger } from "./lib/logger.js";
import { creditPurchasedSeconds, resetMonthlySecondsForUser } from "./lib/videoWallet.js";
import { getBundleBySeconds } from "./lib/videoConfig.js";
import { applyOwnerPlanToProjects } from "./lib/planLimits.js";

type StripeEvent = {
  type: string;
  created: number;
  data: {
    object: Record<string, unknown>;
    previous_attributes?: Record<string, unknown>;
  };
};

async function getPlatformOwnerEmail(): Promise<string | null> {
  try {
    const [owner] = await db.select({ email: usersTable.email }).from(usersTable).where(eq(usersTable.isOwner, true)).limit(1);
    return owner?.email ?? null;
  } catch {
    return null;
  }
}

/** True when an incoming Stripe event is newer than (or first vs) the last one seen. */
export function shouldApplyStripeEvent(existing: Date | null, incoming: Date): boolean {
  if (!existing) return true;
  return incoming.getTime() > existing.getTime();
}

async function notifyPremiumActivation(user: { id: string; plan: string | null; email: string | null }, plan: string): Promise<void> {
  try {
    await db.insert(adminNotificationsTable).values({
      type: "subscription_activated",
      title: `Premium activated - ${plan === "agency" ? "Agency" : "Growth"}`,
      body: `Customer: ${user.email ?? user.id} · Plan: ${plan} · Status: active`,
      link: "/admin/users",
    });
    const ownerEmail = await getPlatformOwnerEmail();
    if (ownerEmail && process.env.RESEND_API_KEY) {
      const { Resend } = await import("resend");
      const resend = new Resend(process.env.RESEND_API_KEY);
      await resend.emails.send({
        from: "GrowthForge <notifications@usegrowthforge.com>",
        to: ownerEmail,
        subject: `🎉 Premium activated - ${plan}`,
        html: `<p>Customer ${user.email ?? user.id} activated ${plan} (status: active).</p>`,
      }).catch((err) => logger.warn({ err }, "Premium activation owner email failed"));
    }
  } catch (err) {
    logger.warn({ err }, "Premium activation notification failed");
  }
}

async function updateUserFromSubscriptionEvent(event: StripeEvent): Promise<void> {
  const sub = event.data.object as {
    id: string;
    customer: string | { id: string };
    status: string;
    current_period_start?: number;
    current_period_end?: number;
    cancel_at_period_end?: boolean;
    items?: {
      data: Array<{ price: { product: string }; current_period_start?: number; current_period_end?: number }>;
    };
  };

  const customerId = typeof sub.customer === "string" ? sub.customer : sub.customer.id;
  if (!customerId) return;

  // Newer Stripe API versions expose the billing period on the subscription
  // ITEM; older ones (and fixtures) put it on the subscription. Support both.
  const periodStartSec =
    sub.current_period_start ?? sub.items?.data?.[0]?.current_period_start ?? null;
  const periodEndSec =
    sub.current_period_end ?? sub.items?.data?.[0]?.current_period_end ?? null;

  // Read prior state + apply the ordering guard BEFORE any mutation (including
  // cancellation), so an older event can never disable a newer subscription.
  const [priorUser] = await db
    .select({ id: usersTable.id, plan: usersTable.plan, email: usersTable.email, subscriptionPeriodStart: usersTable.subscriptionPeriodStart, lastStripeEventAt: usersTable.lastStripeEventAt, stripeSubscriptionId: usersTable.stripeSubscriptionId })
    .from(usersTable)
    .where(eq(usersTable.stripeCustomerId, customerId));

  const eventAt = new Date(event.created * 1000);
  if (!shouldApplyStripeEvent(priorUser?.lastStripeEventAt ?? null, eventAt)) {
    logger.warn({ customerId, eventType: event.type, eventAt, lastSeen: priorUser?.lastStripeEventAt }, "Stripe: dropped out-of-order subscription event");
    return;
  }

  if (event.type === "customer.subscription.deleted") {
    // Identity/idempotency guard: ignore deletion of a subscription that is not
    // the user's current one (an older subscription's deletion must not cancel a
    // newer active subscription).
    if (priorUser?.stripeSubscriptionId && priorUser.stripeSubscriptionId !== sub.id) {
      logger.warn({ customerId, subId: sub.id, current: priorUser.stripeSubscriptionId }, "Stripe: ignored deletion of a non-current subscription");
      return;
    }
    await db
      .update(usersTable)
      .set({ subscriptionStatus: "cancelled", cancelledAt: new Date(), subscriptionPastDueSince: null, lastStripeEventAt: eventAt })
      .where(eq(usersTable.stripeCustomerId, customerId));
    logger.info({ customerId }, "Stripe: subscription deleted - user marked cancelled");
    return;
  }

  const productId = sub.items?.data?.[0]?.price?.product;
  if (!productId) {
    logger.warn({ customerId, eventType: event.type }, "Stripe: no product in subscription items");
    return;
  }

  const result = await db.execute(
    sql`SELECT metadata FROM stripe.products WHERE id = ${productId} LIMIT 1`,
  );
  const metadata = result.rows[0]?.metadata as Record<string, string> | null;
  // NEVER silently default to a paid tier when the Stripe product metadata is
  // missing or unrecognised. Defaulting to "starter" would grant (or overwrite
  // to) Starter access with no basis. Leave the recorded plan untouched and
  // surface an error so the product metadata can be fixed.
  const plan = metadata?.plan ?? null;
  if (!plan) {
    logger.error(
      { customerId, productId, eventType: event.type },
      "Stripe: product metadata.plan missing - leaving user plan unchanged (no silent Starter fallback)",
    );
  }

  const isActive = ["active", "trialing"].includes(sub.status);
  const status   = isActive ? "active" : sub.status;
  // Authoritative Stripe event timestamp (Unix seconds) for the grace window.
  const eventTime = new Date((event.created || Math.floor(Date.now() / 1000)) * 1000);

  // Record the FIRST time the subscription enters past_due. COALESCE keeps the
  // earliest timestamp, so duplicate or re-delivered events cannot extend the
  // grace period. Any non-past_due status (recovery or terminal) clears it.
  const pastDueSince =
    status === "past_due"
      ? sql`COALESCE(${usersTable.subscriptionPastDueSince}, ${eventTime})`
      : null;

  // Never let an out-of-order/older webhook overwrite a newer billing period.
  const incomingPeriod = periodStartSec ? new Date(periodStartSec * 1000) : null;
  const setFields: Record<string, unknown> = {
    subscriptionStatus:   status,
    stripeSubscriptionId: sub.id,
    subscriptionPastDueSince: pastDueSince,
    lastStripeEventAt: eventAt,
    subscriptionPeriodEnd: periodEndSec ? new Date(periodEndSec * 1000) : null,
    cancelAtPeriodEnd: sub.cancel_at_period_end ?? false,
  };
  // Only touch the recorded plan when we have an authoritative plan from Stripe.
  if (plan) setFields.plan = plan;
  if (incomingPeriod && (!priorUser?.subscriptionPeriodStart || incomingPeriod.getTime() > priorUser.subscriptionPeriodStart.getTime())) {
    setFields.subscriptionPeriodStart = incomingPeriod;
  }

  await db
    .update(usersTable)
    .set(setFields)
    .where(eq(usersTable.stripeCustomerId, customerId));

  if (priorUser?.id && plan) {
    try {
      const n = await applyOwnerPlanToProjects(priorUser.id, plan);
      logger.info({ userId: priorUser.id, plan, projectsUpdated: n }, "Stripe: cascaded owner plan onto projects");
    } catch (err) {
      logger.warn({ err, userId: priorUser.id, plan }, "Stripe: user plan saved but project cascade failed");
    }
  }

  logger.info({ customerId, plan, stripeStatus: status }, "Stripe: user plan synced from subscription event");

  // Event A: notify platform owner on NEW Growth/Agency activation or qualifying upgrade
  // (not on regular monthly renewals where the plan is unchanged).
  if ((plan === "growth" || plan === "agency") && status === "active" && priorUser && priorUser.plan !== plan) {
    await notifyPremiumActivation(priorUser, plan);
  }

  // Reset monthly video seconds on subscription renewal/upgrade
  if (plan && (event.type === "customer.subscription.updated" || event.type === "customer.subscription.created")) {
    try {
      const [user] = await db
        .select({ id: usersTable.id })
        .from(usersTable)
        .where(eq(usersTable.stripeCustomerId, customerId));
      if (user?.id) {
        await resetMonthlySecondsForUser(user.id, plan, periodStartSec ? new Date(periodStartSec * 1000) : undefined);
        logger.info({ userId: user.id, plan }, "Monthly video seconds reset on subscription event");
      }
    } catch (err) {
      logger.warn({ err, customerId }, "Failed to reset video wallet on subscription event - non-fatal");
    }
  }
}

async function handleCheckoutCompleted(event: StripeEvent): Promise<void> {
  const session = event.data.object as {
    id: string;
    metadata?: Record<string, string> | null;
    amount_total?: number | null;
    payment_status?: string;
  };

  const meta = session.metadata ?? {};
  if (meta.type !== "video_seconds") return;

  const { userId, seconds: secondsStr, plan } = meta;
  if (!userId || !secondsStr) {
    logger.warn({ sessionId: session.id }, "video_seconds checkout missing userId/seconds metadata");
    return;
  }

  const seconds      = parseInt(secondsStr, 10);
  const blueprints   = getBundleBySeconds(seconds)?.blueprints ?? Math.floor(seconds / 15);
  const amountPaidUsd = (session.amount_total ?? 0) / 100;

  if (!Number.isFinite(seconds) || seconds <= 0) {
    logger.warn({ sessionId: session.id, secondsStr }, "Invalid seconds in video_seconds checkout metadata");
    return;
  }

  if (session.payment_status !== "paid") {
    logger.warn({ sessionId: session.id, paymentStatus: session.payment_status }, "checkout.session.completed but payment_status != paid - skipping");
    return;
  }

  try {
    const balance = await creditPurchasedSeconds(userId, seconds, session.id, amountPaidUsd, plan, blueprints);
    logger.info({ userId, seconds, blueprints, amountPaidUsd, newSeconds: balance.purchasedSecondsRemaining, newBlueprints: balance.purchasedBlueprints }, "Video credits + blueprints purchased and applied");
  } catch (err) {
    logger.error({ err, userId, seconds, sessionId: session.id }, "Failed to credit purchased video seconds");
    throw err;
  }
}

export class WebhookHandlers {
  static async processWebhook(payload: Buffer, signature: string): Promise<void> {
    if (!Buffer.isBuffer(payload)) {
      throw new Error(
        "STRIPE WEBHOOK ERROR: Payload must be a Buffer. " +
          "Ensure webhook route is registered BEFORE app.use(express.json()).",
      );
    }

    let syncOk = false;
    let syncErr: unknown;
    try {
      const sync = await getStripeSync();
      await sync.processWebhook(payload, signature);
      syncOk = true;
    } catch (err) {
      syncErr = err;
    }

    if (!syncOk) {
      let altOk = false;
      try {
        const stripe = getUncachableStripeClient();
        for (const secret of [
          process.env.STRIPE_WEBHOOK_SECRET,
          process.env.STRIPE_WEBHOOK_SECRET_SECONDARY,
        ].map((s) => s?.trim()).filter((s): s is string => Boolean(s))) {
          try {
            stripe.webhooks.constructEvent(payload, signature, secret);
            altOk = true;
            logger.warn("Stripe webhook verified with an alternate signing secret; stripe-replit-sync skipped for this delivery");
            break;
          } catch {
            // try next secret
          }
        }
      } catch (err) {
        logger.warn({ err }, "Alternate Stripe webhook verification unavailable");
      }
      if (!altOk) {
        throw syncErr instanceof Error ? syncErr : new Error("Stripe webhook signature verification failed");
      }
    }

    try {
      const event = JSON.parse(payload.toString()) as StripeEvent;

      if (
        event.type === "customer.subscription.created" ||
        event.type === "customer.subscription.updated" ||
        event.type === "customer.subscription.deleted"
      ) {
        await updateUserFromSubscriptionEvent(event);
      }

      if (event.type === "checkout.session.completed") {
        await handleCheckoutCompleted(event);
      }
    } catch (err) {
      logger.warn({ err }, "Stripe webhook: user-sync parse failed (stripe schema sync succeeded)");
    }
  }
}
