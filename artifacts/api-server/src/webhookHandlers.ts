import { getStripeSync, getUncachableStripeClient } from "./stripeClient.js";
import { db } from "@workspace/db";
import { usersTable, adminNotificationsTable } from "@workspace/db";
import { eq, sql } from "drizzle-orm";
import { logger } from "./lib/logger.js";
import { creditPurchasedSeconds, resetMonthlySecondsForUser } from "./lib/videoWallet.js";
import { getBundleBySeconds } from "./lib/videoConfig.js";
import { applyOwnerPlanToProjects } from "./lib/planLimits.js";
import { clearStalePeriodEntitlements } from "./lib/periodEntitlements.js";
import {
  activateFromSubscriptionCheckout,
  resolveAccountForStripeIdentity,
  resolvePlanForSubscription,
} from "./lib/subscriptionActivation.js";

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
    metadata?: Record<string, string> | null;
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
  const priorUser = await resolveAccountForStripeIdentity({
    customerId,
    metadataUserId: (sub.metadata as Record<string, string> | null | undefined)?.userId ?? null,
    subscriptionId: sub.id,
  });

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

  // Authoritative plan: fetch the product from Stripe (the local stripe.products
  // mirror can be empty/stale when a webhook lands before the schema sync, which
  // previously left paid customers on Trial). Fall back to the mirror only if
  // the Stripe API call itself fails.
  let plan: string | null = null;
  try {
    const stripe = await getUncachableStripeClient();
    const resolved = await resolvePlanForSubscription(
      stripe,
      sub as unknown as Record<string, unknown>,
    );
    plan = resolved.plan;
  } catch (err) {
    logger.warn({ err, customerId, productId }, "Stripe: authoritative product lookup failed - trying mirror");
  }
  if (!plan) {
    try {
      const result = await db.execute(
        sql`SELECT metadata FROM stripe.products WHERE id = ${productId} LIMIT 1`,
      );
      const metadata = result.rows[0]?.metadata as Record<string, string> | null;
      plan = metadata?.plan ?? null;
    } catch {
      plan = null;
    }
  }
  // NEVER silently default to a paid tier when the Stripe product metadata is
  // missing or unrecognised. Defaulting to "starter" would grant (or overwrite
  // to) Starter access with no basis. Leave the recorded plan untouched and
  // surface an error so the product metadata can be fixed.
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

  // Reset monthly video seconds on subscription renewal/upgrade.
  // Renewal = the incoming billing period start is NEWER than the recorded one.
  // On renewal we also drop any prorated in-period allowance overrides so the
  // full plan allowance applies again. Exactly-once protection: the incoming
  // event must pass the ordering guard above, and the wallet reset itself is
  // period-keyed (shouldResetForPeriod) and row-locked.
  if (plan && (event.type === "customer.subscription.updated" || event.type === "customer.subscription.created")) {
    try {
      const account = priorUser ?? (await resolveAccountForStripeIdentity({ customerId }));
      if (account?.id) {
        const incomingStart = periodStartSec ? new Date(periodStartSec * 1000) : null;
        const isNewPeriod =
          !!incomingStart &&
          (!account.subscriptionPeriodStart ||
            incomingStart.getTime() > account.subscriptionPeriodStart.getTime());

        if (isNewPeriod && incomingStart) {
          try {
            const cleared = await clearStalePeriodEntitlements(account.id, incomingStart);
            logger.info(
              { userId: account.id, newPeriodStart: incomingStart, cleared },
              "Stripe: renewal - cleared prior-period prorated allowances (full plan allowance restored)",
            );
          } catch (err) {
            logger.warn({ err, userId: account.id }, "Failed to clear stale period entitlements on renewal");
          }
        }

        await resetMonthlySecondsForUser(account.id, plan, incomingStart ?? undefined);
        logger.info(
          { userId: account.id, plan, isNewPeriod },
          "Monthly video seconds synced on subscription event",
        );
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
        // Recurring subscription checkout: activate immediately from the
        // authoritative Stripe subscription instead of waiting for (or
        // depending on) customer.subscription.created.
        try {
          const stripe = await getUncachableStripeClient();
          await activateFromSubscriptionCheckout(
            stripe,
            event.data.object as unknown as Parameters<typeof activateFromSubscriptionCheckout>[1],
          );
        } catch (err) {
          logger.error({ err }, "Activation from subscription checkout failed (webhook)");
        }
      }
    } catch (err) {
      logger.warn({ err }, "Stripe webhook: user-sync parse failed (stripe schema sync succeeded)");
    }
  }
}
