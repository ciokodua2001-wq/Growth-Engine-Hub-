import { getStripeSync, getUncachableStripeClient } from "./stripeClient.js";
import { db } from "@workspace/db";
import { usersTable, adminNotificationsTable, subscriptionAdjustmentsTable } from "@workspace/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import { logger } from "./lib/logger.js";
import { creditPurchasedSeconds, resetMonthlySecondsForUser } from "./lib/videoWallet.js";
import { validatePackCheckout } from "./lib/packCheckoutValidation.js";
import { getMonthlySecondsByPlan } from "./lib/videoConfig.js";
import { applyOwnerPlanToProjects } from "./lib/planLimits.js";
import { clearStalePeriodEntitlements } from "./lib/periodEntitlements.js";
import { settlePaidAdjustment } from "./lib/subscriptionUpgrade.js";
import { fulfilRenewal, isFullRenewalBillingReason, renewalIntentExists } from "./lib/renewalFulfillments.js";

/**
 * Thrown when a verified Stripe financial event could NEITHER be applied NOR
 * durably recorded. The HTTP webhook handler must answer with a retryable
 * failure so Stripe redelivers - never a 200.
 */
export class RetryableWebhookError extends Error {
  constructor(message: string, readonly context: Record<string, unknown> = {}) {
    super(message);
    this.name = "RetryableWebhookError";
  }
}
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

  // NOTE: renewal replenishment deliberately does NOT happen here.
  //
  // A newer billing-period timestamp on a subscription event is NOT proof that
  // the renewal invoice was paid. Replenishing here would hand out a free month
  // of generation capacity on an unpaid renewal. Replenishment now happens ONLY
  // in `handleInvoicePaid` after Stripe confirms settlement of the renewal
  // invoice (see below). The generic sync still updates the plan status.

  logger.info(
    { customerId, plan, stripeStatus: status },
    "Stripe: subscription event synced (replenishment deferred to invoice settlement)",
  );
}

/**
 * invoice.paid - the ONLY place renewal capacity is replenished.
 *
 * Two jobs:
 *  1. settle a paid upgrade adjustment (proration invoice) exactly once;
 *  2. replenish a confirmed RENEWAL (billing_reason = subscription_cycle) once
 *     the invoice is genuinely paid and the subscription is in a payable state.
 */
async function handleInvoicePaid(event: StripeEvent): Promise<void> {
  const inv = event.data.object as unknown as {
    id?: string;
    customer?: string | null;
    subscription?: string | { id: string } | null;
    billing_reason?: string | null;
    status?: string | null;
    amount_paid?: number | null;
    payment_intent?: string | { id?: string } | null;
    lines?: { data?: Array<{ period?: { start?: number | null; end?: number | null } | null }> } | null;
    parent?: {
      subscription_details?: {
        subscription?: string | null;
        metadata?: Record<string, string> | null;
      } | null;
    } | null;
  };

  const invoiceId = inv.id ?? null;
  const customerId = inv.customer ?? null;
  const subId =
    typeof inv.subscription === "string"
      ? inv.subscription
      : inv.subscription?.id ??
        inv.parent?.subscription_details?.subscription ??
        null;

  if (inv.status && inv.status !== "paid") {
    logger.info({ invoiceId, status: inv.status }, "Stripe: invoice.paid received but invoice not settled - ignoring replenishment");
    return;
  }

  // 1. paid upgrade adjustment (proration invoice) -> apply stored intent once
  try {
    const settled = await settlePaidAdjustment({
      stripe: await getUncachableStripeClient(),
      invoiceId,
      subscriptionId: subId,
    });
    if (settled.found) {
      logger.info(
        { invoiceId, applied: settled.applied, alreadyApplied: settled.alreadyApplied },
        "Stripe: paid upgrade adjustment settled from invoice.paid",
      );
      return;
    }
  } catch (err) {
    logger.error({ err, invoiceId }, "Stripe: settling paid adjustment from invoice.paid failed (worker will retry)");
  }

  // 2. confirmed renewal -> replenish full monthly allowances exactly once.
  //
  // ONLY a genuine RENEWAL invoice qualifies: `subscription_cycle`. A proration
  // invoice from a mid-cycle upgrade is `subscription_update` and must never be
  // mistaken for a full monthly renewal. Replenishment is gated by a durable,
  // unique marker (subscription, period_start), NOT by comparing against
  // Stripe's reported subscription period - so both webhook orderings and
  // duplicate deliveries converge on exactly one replenishment.
  const reason = inv.billing_reason ?? null;
  if (!isFullRenewalBillingReason(reason)) {
    logger.info({ invoiceId, billingReason: reason }, "Stripe: invoice settled but not a full renewal - no monthly replenishment");
    return;
  }
  if (!customerId) return;

  try {
    const stripe = await getUncachableStripeClient();
    const sub = subId ? await stripe.subscriptions.retrieve(subId) : null;
    if (!sub) return;
    if (!["active", "trialing"].includes(sub.status)) {
      logger.info(
        { invoiceId, subscriptionId: subId, status: sub.status },
        "Stripe: renewal invoice paid but subscription not in a payable state - replenishment withheld",
      );
      return;
    }

    const account = await resolveAccountForStripeIdentity({ customerId, subscriptionId: subId });
    if (!account?.id) {
      logger.warn({ invoiceId, customerId }, "Stripe: paid renewal for an unknown account");
      return;
    }

    const resolved = await resolvePlanForSubscription(stripe, sub);
    const plan = resolved.plan;
    if (!plan) {
      logger.warn({ invoiceId, subscriptionId: subId }, "Stripe: paid renewal but plan could not be resolved");
      return;
    }

    const linePeriod = inv.lines?.data?.[0]?.period ?? null;
    const periodStartSec = linePeriod?.start ?? sub.items?.data?.[0]?.current_period_start ?? null;
    const periodEndSec = linePeriod?.end ?? sub.items?.data?.[0]?.current_period_end ?? null;
    if (!periodStartSec || !periodEndSec) return;
    const periodStart = new Date(periodStartSec * 1000);
    const periodEnd = new Date(periodEndSec * 1000);
    if (!invoiceId) return;

    const monthlyAlloc = await getMonthlySecondsByPlan(plan);
    const fulfilled = await fulfilRenewal({
      userId: account.id,
      stripeSubscriptionId: subId!,
      stripeInvoiceId: invoiceId,
      billingReason: reason,
      periodStart,
      periodEnd,
      plan,
      monthlySecondsAlloc: monthlyAlloc,
      amountPaid: inv.amount_paid ?? null,
    });
    if (!fulfilled.fulfilled) {
      // The obligation could not be applied. If the durable intent exists the
      // worker will finish it; if it does not (database unavailable before
      // intent creation) we must NOT acknowledge: propagate a retryable failure
      // so Stripe redelivers. The customer is never asked to pay again.
      const durable = await renewalIntentExists(subId!, periodStart).catch(() => false);
      logger.error(
        { invoiceId, userId: account.id, error: fulfilled.error, durableIntent: durable },
        durable
          ? "Stripe: renewal fulfilment deferred to the recovery worker (durable intent present)"
          : "Stripe: renewal could NOT be durably recorded - returning retryable failure for redelivery",
      );
      if (!durable) {
        throw new RetryableWebhookError("renewal_obligation_not_persisted", { invoiceId, userId: account.id });
      }
      return;
    }
    if (fulfilled.alreadyFulfilled) {
      logger.info(
        { invoiceId, userId: account.id, periodStart },
        "Stripe: renewal period already fulfilled - skipping duplicate replenishment",
      );
      return;
    }

    logger.info(
      { invoiceId, userId: account.id, plan, periodStart, periodEnd },
      "Stripe: renewal invoice settled - full monthly allowances replenished",
    );
  } catch (err) {
    if (err instanceof RetryableWebhookError) throw err;
    // A transient Stripe retrieval, database lookup or entitlement-resolution
    // failure may occur BEFORE any durable recovery obligation exists. The
    // customer has paid: acknowledging this as success would lose the
    // obligation, so it must surface as a retryable failure and be redelivered.
    logger.error(
      { err, invoiceId },
      "Stripe: renewal replenishment failed before a durable obligation existed - returning retryable failure",
    );
    throw new RetryableWebhookError("renewal_processing_failed_before_durable_intent", { invoiceId });
  }
}

/** invoice.payment_failed / invoice.payment_action_required - never replenish. */
async function handleInvoicePaymentProblem(event: StripeEvent): Promise<void> {
  const inv = event.data.object as unknown as {
    id?: string;
    customer?: string | null;
    subscription?: string | { id: string } | null;
    billing_reason?: string | null;
    status?: string | null;
    attempt_count?: number | null;
    next_payment_attempt?: number | null;
  };
  const subId = typeof inv.subscription === "string" ? inv.subscription : inv.subscription?.id ?? null;
  const customerId = inv.customer ?? null;

  // Only a RECURRING RENEWAL obligation puts an account into delinquency.
  // An unsuccessful mid-cycle UPGRADE must leave the previous paid plan,
  // its access and its remaining allowances exactly as they were.
  if (!isFullRenewalBillingReason(inv.billing_reason)) {
    logger.warn(
      { eventType: event.type, invoiceId: inv.id, billingReason: inv.billing_reason },
      "Stripe: non-renewal invoice payment problem - previous paid plan retained (no delinquency)",
    );
    return;
  }

  try {
    // A stale failure webhook arriving AFTER the customer recovered payment
    // must not re-open delinquency.
    const stripe = await getUncachableStripeClient();
    if (inv.id) {
      try {
        const fresh = await stripe.invoices.retrieve(inv.id);
        if (fresh.status === "paid") {
          logger.info({ invoiceId: inv.id }, "Stripe: stale payment-failure webhook ignored - invoice already paid");
          return;
        }
      } catch {
        /* fall through to the conservative path below */
      }
    }

    const sub = subId ? await stripe.subscriptions.retrieve(subId) : null;
    if (sub && ["active", "trialing"].includes(sub.status)) {
      logger.info(
        { invoiceId: inv.id, subscriptionId: subId, status: sub.status },
        "Stripe: subscription is still payable - not marking the account delinquent",
      );
      return;
    }

    const account = await resolveAccountForStripeIdentity({ customerId, subscriptionId: subId });
    if (!account?.id) return;
    await db
      .update(usersTable)
      .set({
        subscriptionStatus: event.type === "invoice.payment_failed" ? "past_due" : "payment_action_required",
        updatedAt: new Date(),
      })
      .where(eq(usersTable.id, account.id));
    logger.warn(
      {
        eventType: event.type,
        invoiceId: inv.id,
        userId: account.id,
        attemptCount: inv.attempt_count ?? null,
        nextPaymentAttempt: inv.next_payment_attempt ?? null,
      },
      "Stripe: renewal payment not settled - included capacity NOT replenished, existing access preserved",
    );
  } catch (err) {
    logger.error({ err, invoiceId: inv.id }, "Stripe: failed to record unpaid renewal state");
    throw err;
  }
}

async function handleCheckoutCompleted(event: StripeEvent): Promise<void> {
  const session = event.data.object as {
    id: string;
    status?: string | null;
    currency?: string | null;
    customer?: string | { id?: string } | null;
    metadata?: Record<string, string> | null;
    amount_total?: number | null;
    payment_status?: string;
  };

  const meta = session.metadata ?? {};
  if (meta.type !== "video_seconds") return;

  // Same authoritative validation as the authenticated verification endpoint:
  // account ownership against the session's Stripe customer, approved bundle,
  // paid + complete status, commercial currency and catalogue price.
  const check = await validatePackCheckout(session);
  if (!check.ok) {
    if (check.reason === "payment_not_confirmed") {
      logger.warn(
        { sessionId: session.id, paymentStatus: session.payment_status, status: session.status },
        "Video-credit checkout not paid yet - awaiting async payment confirmation",
      );
      return;
    }
    logger.error(
      { sessionId: session.id, reason: check.reason },
      "Video-credit checkout failed authoritative validation - not crediting",
    );
    throw new RetryableWebhookError("pack_checkout_not_credited", {
      sessionId: session.id,
      reason: check.reason,
    });
  }

  const balance = await creditPurchasedSeconds(
    check.userId,
    check.bundle.seconds,
    session.id,
    check.amountPaidUsd,
    meta.plan,
    check.bundle.blueprints,
  );
  logger.info(
    {
      userId: check.userId,
      seconds: check.bundle.seconds,
      blueprints: check.bundle.blueprints,
      amountPaidUsd: check.amountPaidUsd,
      newSeconds: balance.purchasedSecondsRemaining,
      newBlueprints: balance.purchasedBlueprints,
    },
    "Video credits + blueprints purchased and applied",
  );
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

      if (event.type === "invoice.paid") {
        await handleInvoicePaid(event);
      }

      if (event.type === "invoice.payment_failed" || event.type === "invoice.payment_action_required") {
        await handleInvoicePaymentProblem(event);
      }

      if (
        event.type === "customer.subscription.pending_update_applied" ||
        event.type === "customer.subscription.pending_update_expired"
      ) {
        try {
          const stripe = await getUncachableStripeClient();
          const sub = event.data.object as unknown as { id?: string };
          if (sub?.id) {
            const full = await stripe.subscriptions.retrieve(sub.id, { expand: ["latest_invoice"] });
            if (event.type === "customer.subscription.pending_update_applied") {
              const inv = (full as unknown as { latest_invoice?: { id?: string } }).latest_invoice ?? null;
              await settlePaidAdjustment({ stripe, invoiceId: inv?.id ?? null, subscriptionId: full.id });
            } else {
              await db
                .update(subscriptionAdjustmentsTable)
                .set({ status: "failed", failureReason: "pending_update_expired", nextAttemptAt: null, updatedAt: new Date() })
                .where(
                  and(
                    eq(subscriptionAdjustmentsTable.stripeSubscriptionId, full.id),
                    isNull(subscriptionAdjustmentsTable.entitlementAppliedAt),
                  ),
                );
            }
          }
        } catch (err) {
          logger.warn({ err, eventType: event.type }, "Stripe: pending-update event handling failed (worker will retry)");
        }
      }

      if (
        event.type === "checkout.session.completed" ||
        event.type === "checkout.session.async_payment_succeeded"
      ) {
        // Pack credit failure must never be swallowed: propagate (503) so the
        // genuine event is redelivered. Crediting is idempotent per session.
        await handleCheckoutCompleted(event);
        // Recurring subscription checkout: activate immediately from the
        // authoritative Stripe subscription instead of waiting for (or
        // depending on) customer.subscription.created. A subscription session
        // that is still unactivated is NOT acknowledged - the customer would
        // otherwise be shown "Confirming..." forever with no redelivery due.
        const stripe = await getUncachableStripeClient();
        const activation = await activateFromSubscriptionCheckout(
          stripe,
          event.data.object as unknown as Parameters<typeof activateFromSubscriptionCheckout>[1],
        );
        if (!activation.activated && activation.reason !== "not_subscription_mode") {
          throw new RetryableWebhookError("subscription_checkout_not_activated", {
            sessionId: event.data.object.id,
            reason: activation.reason,
          });
        }
      }
    } catch (err) {
      // A verified financial event that could NEITHER be applied NOR durably
      // recorded must NOT be acknowledged: the HTTP layer answers 503 so Stripe
      // redelivers. Signature failures are raised earlier and stay HTTP 400.
      if (err instanceof RetryableWebhookError) throw err;
      logger.error({ err }, "Stripe webhook: verified event not applied - requesting redelivery");
      throw new RetryableWebhookError("financial_event_not_applied", {
        cause: err instanceof Error ? err.message.slice(0, 200) : "unknown",
      });
    }
  }
}
