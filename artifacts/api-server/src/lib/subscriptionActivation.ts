import type Stripe from "stripe";
import { eq } from "drizzle-orm";
import { db, usersTable } from "@workspace/db";
import { logger } from "./logger.js";
import {
  subscriptionPeriod,
  syncUserEntitlementFromSubscription,
  clearPendingCheckout,
} from "./subscriptionManagement.js";

/**
 * Subscription activation chain (server-authoritative).
 *
 * A successful, eligible Stripe payment must activate the purchased plan across
 * the whole account without the customer signing out, clearing storage or
 * recreating projects. Activation is ALWAYS derived from Stripe's authoritative
 * subscription object - never from a success URL, browser state or client
 * supplied values.
 */

const PAID_PLANS = new Set(["starter", "get-going", "growth", "agency"]);
const LIVE_STATUSES = new Set(["active", "trialing"]);

export interface ResolvedSubscriptionPlan {
  plan: string | null;
  priceId: string | null;
  productId: string | null;
}

/** Read the authoritative plan slug for a subscription from Stripe metadata. */
export async function resolvePlanForSubscription(
  stripe: Stripe,
  sub: Stripe.Subscription | Record<string, unknown>,
): Promise<ResolvedSubscriptionPlan> {
  const anySub = sub as unknown as {
    items?: { data?: Array<{ price?: unknown }> };
    metadata?: Record<string, string> | null;
  };
  const priceObj = anySub.items?.data?.[0]?.price;

  let priceId: string | null = null;
  let productId: string | null = null;
  let planFromProduct: string | null = null;

  if (typeof priceObj === "string") {
    priceId = priceObj;
  } else if (priceObj && typeof priceObj === "object") {
    const p = priceObj as { id?: string; product?: unknown };
    priceId = p.id ?? null;
    if (typeof p.product === "string") productId = p.product;
    if (p.product && typeof p.product === "object") {
      const prod = p.product as { id?: string; metadata?: Record<string, string> };
      productId = prod.id ?? null;
      planFromProduct = prod.metadata?.plan ?? null;
    }
  }

  // 1) Product already embedded on the price -> authoritative metadata.
  if (planFromProduct && PAID_PLANS.has(planFromProduct)) {
    return { plan: planFromProduct, priceId, productId };
  }

  // 2) Retrieve the product from Stripe (the local stripe.products mirror can be
  //    empty/stale when a webhook beats the schema sync - that was one root
  //    cause of paid subscriptions leaving accounts on Trial).
  if (productId) {
    try {
      const prod = await stripe.products.retrieve(productId);
      const plan = prod.metadata?.plan ?? null;
      if (plan && PAID_PLANS.has(plan)) return { plan, priceId, productId };
    } catch (err) {
      logger.warn({ err, productId }, "Stripe: product retrieve failed while resolving plan");
    }
  }

  // 3) Last resort: expand the price's product.
  if (priceId) {
    try {
      const price = await stripe.prices.retrieve(priceId, { expand: ["product"] });
      const prod = price.product as unknown as { id?: string; metadata?: Record<string, string> };
      if (prod && typeof prod === "object") {
        productId = prod.id ?? productId;
        const plan = prod.metadata?.plan ?? null;
        if (plan && PAID_PLANS.has(plan)) return { plan, priceId, productId };
      }
    } catch (err) {
      logger.warn({ err, priceId }, "Stripe: price retrieve failed while resolving plan");
    }
  }

  return { plan: null, priceId, productId };
}

export interface StripeAccountRow {
  id: string;
  plan: string | null;
  email: string | null;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  subscriptionPeriodStart: Date | null;
  lastStripeEventAt: Date | null;
}

/**
 * Resolve the GrowthForge account that owns a Stripe subscription. Uses the
 * customer mapping first, then the metadata.userId we stamp on checkout and on
 * the subscription itself (so a missing/never-persisted customer mapping can
 * no longer silently strand a paid customer on Trial).
 */
export async function resolveAccountForStripeIdentity(opts: {
  customerId?: string | null;
  metadataUserId?: string | null;
  subscriptionId?: string | null;
}): Promise<StripeAccountRow | null> {
  const cols = {
    id: usersTable.id,
    plan: usersTable.plan,
    email: usersTable.email,
    stripeCustomerId: usersTable.stripeCustomerId,
    stripeSubscriptionId: usersTable.stripeSubscriptionId,
    subscriptionPeriodStart: usersTable.subscriptionPeriodStart,
    lastStripeEventAt: usersTable.lastStripeEventAt,
  };

  if (opts.customerId) {
    const [byCustomer] = await db
      .select(cols)
      .from(usersTable)
      .where(eq(usersTable.stripeCustomerId, opts.customerId))
      .limit(1);
    if (byCustomer) return byCustomer;
  }

  if (opts.subscriptionId) {
    const [bySub] = await db
      .select(cols)
      .from(usersTable)
      .where(eq(usersTable.stripeSubscriptionId, opts.subscriptionId))
      .limit(1);
    if (bySub) return bySub;
  }

  if (opts.metadataUserId) {
    const [byMeta] = await db
      .select(cols)
      .from(usersTable)
      .where(eq(usersTable.id, opts.metadataUserId))
      .limit(1);
    if (byMeta) {
      // Heal a missing customer mapping so future webhooks resolve directly.
      if (!byMeta.stripeCustomerId && opts.customerId) {
        await db
          .update(usersTable)
          .set({ stripeCustomerId: opts.customerId, updatedAt: new Date() })
          .where(eq(usersTable.id, byMeta.id));
        byMeta.stripeCustomerId = opts.customerId;
      }
      return byMeta;
    }
  }

  return null;
}

export interface ActivationResult {
  activated: boolean;
  pending?: boolean;
  reason: string;
  userId?: string;
  plan?: string | null;
  subscriptionId?: string | null;
}

/**
 * Handle a completed Checkout Session for a RECURRING subscription.
 *
 * Previously subscription-mode `checkout.session.completed` was ignored
 * entirely (the handler returned unless `metadata.type === "video_seconds"`),
 * so activation depended solely on the `customer.subscription.created` webhook
 * - which can be delayed, dropped, or arrive before the product mirror syncs.
 *
 * Now we fetch the subscription from Stripe (authoritative), resolve the plan
 * from Stripe product metadata and reconcile the account immediately.
 */
export async function activateFromSubscriptionCheckout(
  stripe: Stripe,
  session: {
    id: string;
    mode?: string | null;
    payment_status?: string | null;
    customer?: string | { id: string } | null;
    subscription?: string | { id: string } | null;
    metadata?: Record<string, string> | null;
  },
): Promise<ActivationResult> {
  if (session.mode !== "subscription") {
    return { activated: false, reason: "not_subscription_mode" };
  }

  const paid =
    session.payment_status === "paid" || session.payment_status === "no_payment_required";
  if (!paid) {
    return { activated: false, pending: true, reason: "payment_not_confirmed" };
  }

  const customerId =
    typeof session.customer === "string" ? session.customer : session.customer?.id ?? null;
  const subId =
    typeof session.subscription === "string"
      ? session.subscription
      : session.subscription?.id ?? null;
  if (!subId) return { activated: false, pending: true, reason: "no_subscription_on_session" };

  let sub: Stripe.Subscription;
  try {
    sub = await stripe.subscriptions.retrieve(subId, {
      expand: ["items.data.price.product"],
    });
  } catch (err) {
    logger.warn({ err, subId, sessionId: session.id }, "Activation: subscription retrieve failed");
    return { activated: false, pending: true, reason: "subscription_retrieve_failed" };
  }

  const account = await resolveAccountForStripeIdentity({
    customerId,
    metadataUserId: session.metadata?.userId ?? (sub.metadata as Record<string, string> | null)?.userId ?? null,
    subscriptionId: sub.id,
  });
  if (!account) {
    logger.error({ sessionId: session.id, customerId, subId }, "Activation: no GrowthForge account matches Stripe identity");
    return { activated: false, reason: "account_not_found" };
  }

  const { plan } = await resolvePlanForSubscription(stripe, sub);
  if (!plan) {
    logger.error({ sessionId: session.id, subId }, "Activation: subscription product has no approved plan metadata");
    return { activated: false, reason: "plan_metadata_missing", userId: account.id };
  }

  if (!LIVE_STATUSES.has(sub.status)) {
    return {
      activated: false,
      pending: true,
      reason: `subscription_${sub.status}`,
      userId: account.id,
      plan,
      subscriptionId: sub.id,
    };
  }

  const sp = subscriptionPeriod(sub);
  await syncUserEntitlementFromSubscription(
    account.id,
    sub,
    plan,
    sp.start ? new Date(sp.start * 1000) : undefined,
  );
  await clearPendingCheckout(account.id);

  logger.info(
    { userId: account.id, plan, subscriptionId: sub.id, sessionId: session.id },
    "Activation: subscription checkout reconciled and entitlements applied",
  );

  return { activated: true, reason: "activated", userId: account.id, plan, subscriptionId: sub.id };
}

/**
 * Reconcile a live subscription for an account from Stripe (used by the
 * bounded-polling verification endpoint and by manual/owner recovery).
 */
export async function reconcileAccountSubscription(
  stripe: Stripe,
  userId: string,
): Promise<{ plan: string | null; status: string | null; pending: boolean }> {
  const [user] = await db
    .select({
      id: usersTable.id,
      stripeCustomerId: usersTable.stripeCustomerId,
      stripeSubscriptionId: usersTable.stripeSubscriptionId,
    })
    .from(usersTable)
    .where(eq(usersTable.id, userId));

  if (!user) return { plan: null, status: null, pending: false };

  let sub: Stripe.Subscription | null = null;
  if (user.stripeSubscriptionId) {
    try {
      sub = await stripe.subscriptions.retrieve(user.stripeSubscriptionId, {
        expand: ["items.data.price.product"],
      });
    } catch {
      sub = null;
    }
  }
  if (!sub && user.stripeCustomerId) {
    try {
      const list = await stripe.subscriptions.list({
        customer: user.stripeCustomerId,
        status: "all",
        limit: 10,
        expand: ["data.items.data.price.product"],
      });
      sub = list.data.find((s) => LIVE_STATUSES.has(s.status)) ?? list.data[0] ?? null;
    } catch {
      sub = null;
    }
  }
  if (!sub) return { plan: null, status: null, pending: false };

  const { plan } = await resolvePlanForSubscription(stripe, sub);
  if (!plan) return { plan: null, status: sub.status, pending: false };

  if (!LIVE_STATUSES.has(sub.status)) {
    return { plan, status: sub.status, pending: true };
  }

  const sp = subscriptionPeriod(sub);
  await syncUserEntitlementFromSubscription(
    userId,
    sub,
    plan,
    sp.start ? new Date(sp.start * 1000) : undefined,
  );
  await clearPendingCheckout(userId);
  return { plan, status: sub.status, pending: false };
}
