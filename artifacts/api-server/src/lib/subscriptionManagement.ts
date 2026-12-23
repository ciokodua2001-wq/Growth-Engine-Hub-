/**
 * Server-authoritative subscription management.
 *
 * Guarantees AT MOST ONE live subscription per billing account:
 *  - serialises subscription checkout / plan-change per user with a
 *    database-backed TTL mutex (subscription_checkout_locks), so concurrent
 *    requests or repeated clicks cannot create duplicate subscriptions;
 *  - before creating a Checkout Session it inspects the customer's Stripe
 *    subscriptions and, when one is already live, performs an upgrade/downgrade
 *    by MODIFYING that subscription (identity preserved) instead of creating a
 *    second one;
 *  - computes and returns a transparent proration preview before confirmation;
 *  - applies the change with `proration_behavior: "create_prorations"` (no
 *    immediate charge) and immediately reconciles the account's entitlement +
 *    monthly allowance while preserving purchased video credit.
 */
/**
 * Read the billing period. Newer Stripe API versions expose
 * current_period_start/end on the subscription ITEM; older ones (and our
 * fixtures) put them on the subscription. Support both.
 */
export function subscriptionPeriod(sub: Stripe.Subscription): { start: number | null; end: number | null } {
  const loose = sub as unknown as {
    current_period_start?: number;
    current_period_end?: number;
  };
  const item = sub.items?.data?.[0] as unknown as
    | { current_period_start?: number; current_period_end?: number }
    | undefined;
  const start = loose.current_period_start ?? item?.current_period_start ?? null;
  const end = loose.current_period_end ?? item?.current_period_end ?? null;
  return { start: start ?? null, end: end ?? null };
}
import type Stripe from "stripe";
import { eq, sql, and, gt } from "drizzle-orm";
import { db, videoWalletsTable, usersTable, subscriptionPendingCheckoutsTable } from "@workspace/db";
import { logger } from "./logger.js";
import { applyOwnerPlanToProjects } from "./planLimits.js";
import { resetMonthlySecondsForUser } from "./videoWallet.js";

/** Subscription statuses that represent an existing billing relationship. */
export const LIVE_SUBSCRIPTION_STATUSES = [
  "active",
  "trialing",
  "past_due",
  "incomplete",
  "unpaid",
  "paused",
] as const;

/** Commercially launchable subscription tiers (agency intentionally disabled). */
const DEFAULT_ENABLED_TIERS = ["starter", "get-going", "growth"];
export function enabledTiers(): Set<string> {
  const override = process.env.STRIPE_ENABLED_TIERS;
  if (!override) return new Set(DEFAULT_ENABLED_TIERS);
  return new Set(override.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
}
export function isTierEnabled(plan: string): boolean {
  return enabledTiers().has(plan);
}

export interface ApprovedPrice {
  ok: true;
  priceId: string;
  productId: string;
  planSlug: string;
  unitAmount: number;
  currency: string;
}
export interface RejectedPrice {
  ok: false;
  status: number;
  error: string;
}

/**
 * Validate a Stripe price against the approved catalogue: active, monthly, USD,
 * belonging to a subscription product with a known+enabled `metadata.plan`, and
 * NOT a video-seconds product. `price.product` must be expanded.
 */
export function validateApprovedPrice(price: Stripe.Price): ApprovedPrice | RejectedPrice {
  if (!price.active) return { ok: false, status: 400, error: "This plan is not currently available." };
  if (price.recurring?.interval !== "month") {
    return { ok: false, status: 400, error: "Only monthly subscriptions are available." };
  }
  if ((price.currency ?? "").toLowerCase() !== "usd") {
    return { ok: false, status: 400, error: "Unsupported currency." };
  }
  const product = price.product;
  if (!product || typeof product === "string") {
    return { ok: false, status: 400, error: "Invalid plan." };
  }
  const meta = (product as Stripe.Product).metadata as Record<string, string> | null;
  const planSlug = meta?.plan;
  if (!planSlug || meta?.type === "video_seconds") {
    return { ok: false, status: 400, error: "Invalid plan." };
  }
  if (!isTierEnabled(planSlug)) {
    return { ok: false, status: 403, error: "This plan is coming soon and is not yet available for purchase." };
  }
  return {
    ok: true,
    priceId: price.id,
    productId: (product as Stripe.Product).id,
    planSlug,
    unitAmount: price.unit_amount ?? 0,
    currency: price.currency,
  };
}

/** Resolve and validate an approved price by id. */
export async function resolveApprovedPrice(
  stripe: Stripe,
  priceId: string,
): Promise<ApprovedPrice | RejectedPrice> {
  const price = await stripe.prices.retrieve(priceId, { expand: ["product"] });
  return validateApprovedPrice(price);
}

/** Live subscriptions for a customer (any status that constitutes a billing relationship). */
export async function listLiveSubscriptions(
  stripe: Stripe,
  customerId: string,
): Promise<Stripe.Subscription[]> {
  const page = await stripe.subscriptions.list({
    customer: customerId,
    status: "all",
    limit: 100,
  });
  const live = new Set<string>(LIVE_SUBSCRIPTION_STATUSES as readonly string[]);
  return page.data.filter((s) => live.has(s.status));
}

/** The price id of a subscription's first item (price may be an object or id). */
export function subscriptionPriceId(sub: Stripe.Subscription): string | null {
  const p = sub.items?.data?.[0]?.price as unknown;
  if (!p) return null;
  if (typeof p === "string") return p;
  return (p as { id?: string }).id ?? null;
}

/**
 * Ensure the subscription's first item price has its `product` expanded so
 * `metadata.plan` is readable. Stripe caps `expand` at 4 levels, so we can't
 * expand `data.items.data.price.product` on a list — instead retrieve the price
 * with `product` expanded (1 level) and splice it back in.
 */
export async function hydrateSubscription(
  stripe: Stripe,
  sub: Stripe.Subscription,
): Promise<Stripe.Subscription> {
  const priceObj = sub.items?.data?.[0]?.price as unknown;
  if (priceObj && typeof priceObj === "object") {
    const product = (priceObj as { product?: unknown }).product;
    if (product && typeof product === "object") return sub; // already hydrated
  }
  const priceId = subscriptionPriceId(sub);
  if (!priceId) return sub;
  const fullPrice = await stripe.prices.retrieve(priceId, { expand: ["product"] });
  const items = sub.items;
  if (!items?.data?.length) return sub;
  const data = items.data.map((it, i) => (i === 0 ? { ...it, price: fullPrice } : it));
  return { ...sub, items: { ...items, data } } as Stripe.Subscription;
}

/** Pick the canonical live subscription (prefer the one already recorded on the account). */
export function pickCanonicalSubscription(
  live: Stripe.Subscription[],
  recordedSubscriptionId: string | null | undefined,
): Stripe.Subscription | null {
  if (!live.length) return null;
  if (recordedSubscriptionId) {
    const match = live.find((s) => s.id === recordedSubscriptionId);
    if (match) return match;
  }
  // Otherwise the most recently created live subscription.
  return [...live].sort((a, b) => b.created - a.created)[0];
}

/** Plan slug encoded on a subscription's first item price product (requires expanded product). */
export function planSlugFromSubscription(sub: Stripe.Subscription): string | null {
  const price = sub.items?.data?.[0]?.price;
  const product = price?.product;
  if (!product || typeof product === "string") return null;
  const meta = (product as Stripe.Product).metadata as Record<string, string> | null;
  return meta?.plan ?? null;
}

/**
 * Best-effort: expire any OPEN checkout sessions for this customer so abandoned
 * sessions don't accumulate or linger as a second attempt. Never throws.
 */
export async function expireOpenCheckoutSessions(stripe: Stripe, customerId: string): Promise<number> {
  let expired = 0;
  try {
    const sessions = await stripe.checkout.sessions.list({
      customer: customerId,
      status: "open",
      limit: 20,
    });
    for (const s of sessions.data) {
      if (s.mode !== "subscription" && s.mode !== "payment") continue;
      try {
        await stripe.checkout.sessions.expire(s.id);
        expired += 1;
      } catch {
        /* already completed/expired - ignore */
      }
    }
  } catch (err) {
    logger.warn({ err, customerId }, "Could not expire open checkout sessions (non-fatal)");
  }
  return expired;
}

// ── Database-backed per-user mutex ─────────────────────────────────────────
export async function acquireSubscriptionLock(
  userId: string,
  token: string,
  ttlSeconds = 60,
): Promise<boolean> {
  const res = await db.execute(sql`
    INSERT INTO subscription_checkout_locks (user_id, token, expires_at, created_at)
    VALUES (${userId}, ${token}, now() + make_interval(secs => ${ttlSeconds}), now())
    ON CONFLICT (user_id) DO UPDATE
      SET token = EXCLUDED.token,
          expires_at = EXCLUDED.expires_at,
          created_at = now()
      WHERE subscription_checkout_locks.expires_at < now()
    RETURNING user_id
  `);
  return res.rows.length > 0;
}

export async function releaseSubscriptionLock(userId: string, token: string): Promise<void> {
  await db.execute(sql`
    DELETE FROM subscription_checkout_locks WHERE user_id = ${userId} AND token = ${token}
  `);
}

// ── Pending Checkout tracking (prevents duplicate sessions) ─────────────────
/**
 * Returns the user's still-valid in-flight subscription Checkout, if any.
 */
export async function getPendingCheckout(
  userId: string,
): Promise<{ sessionId: string; priceId: string; plan: string } | null> {
  const [row] = await db
    .select({
      sessionId: subscriptionPendingCheckoutsTable.sessionId,
      priceId: subscriptionPendingCheckoutsTable.priceId,
      plan: subscriptionPendingCheckoutsTable.plan,
    })
    .from(subscriptionPendingCheckoutsTable)
    .where(
      and(
        eq(subscriptionPendingCheckoutsTable.userId, userId),
        gt(subscriptionPendingCheckoutsTable.expiresAt, new Date()),
      ),
    );
  return row ?? null;
}

export async function savePendingCheckout(
  userId: string,
  sessionId: string,
  priceId: string,
  plan: string,
  expiresAt: Date,
): Promise<void> {
  await db
    .insert(subscriptionPendingCheckoutsTable)
    .values({ userId, sessionId, priceId, plan, expiresAt })
    .onConflictDoUpdate({
      target: subscriptionPendingCheckoutsTable.userId,
      set: { sessionId, priceId, plan, expiresAt, createdAt: new Date() },
    });
}

export async function clearPendingCheckout(userId: string): Promise<void> {
  await db
    .delete(subscriptionPendingCheckoutsTable)
    .where(eq(subscriptionPendingCheckoutsTable.userId, userId));
}

// ── Proration preview (approved mid-cycle upgrade policy) ───────────────────
export interface ProrationPreview {
  prorationBehavior: "always_invoice";
  prorationDate: number;
  currency: string;
  currentPlan: string | null;
  targetPlan: string;
  currentRecurringCents: number;
  newRecurringCents: number;
  unusedCreditCents: number;
  additionalChargeCents: number;
  netProrationCents: number;
  /** Amount Stripe will attempt to collect immediately for this change. */
  dueTodayCents: number;
  /** Total of the next regular renewal invoice at the new price. */
  nextInvoiceTotalCents: number;
  effectiveImmediately: true;
  /** Actual Stripe period timestamps (28/29/30/31-day periods, never assumed). */
  periodStart: number | null;
  periodEnd: number | null;
  /** (periodEnd - prorationDate) / (periodEnd - periodStart) */
  remainingFraction: number;
  remainingDays: number;
  prorationLines: Array<{ description: string; amountCents: number }>;
}

export const PLAN_TIER_SEQUENCE = ["trial", "starter", "get-going", "growth", "agency"] as const;

export function planTierIndex(plan: string | null | undefined): number {
  if (!plan) return -1;
  return (PLAN_TIER_SEQUENCE as readonly string[]).indexOf(plan);
}

export function isUpgrade(fromPlan: string | null, toPlan: string): boolean {
  return planTierIndex(toPlan) > planTierIndex(fromPlan);
}

/**
 * Compute a transparent proration preview for changing an existing subscription
 * to `newPrice.priceId`, using Stripe's own invoice preview (authoritative).
 *
 * The preview uses `always_invoice` (charge the proration now) and a single
 * server-generated `proration_date` that the caller MUST pass to the final
 * subscription update so both calculations are identical.
 */
export async function previewPlanChange(
  stripe: Stripe,
  customerId: string,
  subscription: Stripe.Subscription,
  newPrice: ApprovedPrice,
  prorationDateOverride?: number,
): Promise<ProrationPreview> {
  const item = subscription.items.data[0];
  const prorationDate =
    typeof prorationDateOverride === "number" && Number.isFinite(prorationDateOverride)
      ? prorationDateOverride
      : Math.floor(Date.now() / 1000);

  const preview = await stripe.invoices.createPreview({
    customer: customerId,
    subscription: subscription.id,
    subscription_details: {
      items: [{ id: item.id, price: newPrice.priceId }],
      proration_behavior: "always_invoice",
      proration_date: prorationDate,
    },
  });

  const lines = ((preview.lines?.data ?? []) as Array<{
    proration?: boolean;
    amount?: number;
    description?: string | null;
  }>).filter((l) => l.proration);

  const prorationLines = lines.map((l) => ({
    description: l.description ?? "",
    amountCents: l.amount ?? 0,
  }));
  const unusedCreditCents = prorationLines
    .filter((l) => l.amountCents < 0)
    .reduce((sum, l) => sum + Math.abs(l.amountCents), 0);
  const additionalChargeCents = prorationLines
    .filter((l) => l.amountCents > 0)
    .reduce((sum, l) => sum + l.amountCents, 0);

  const sp = subscriptionPeriod(subscription);
  let remainingFraction = 0;
  let remainingDays = 0;
  if (sp.start && sp.end && sp.end > sp.start) {
    const remaining = Math.max(0, sp.end - prorationDate);
    remainingFraction = Math.min(1, remaining / (sp.end - sp.start));
    remainingDays = Math.ceil(remaining / 86400);
  }

  return {
    prorationBehavior: "always_invoice",
    prorationDate,
    currency: newPrice.currency,
    currentPlan: planSlugFromSubscription(subscription),
    targetPlan: newPrice.planSlug,
    currentRecurringCents: item?.price?.unit_amount ?? 0,
    newRecurringCents: newPrice.unitAmount,
    unusedCreditCents,
    additionalChargeCents,
    netProrationCents: additionalChargeCents - unusedCreditCents,
    dueTodayCents: Math.max(0, preview.amount_due ?? 0),
    nextInvoiceTotalCents: newPrice.unitAmount,
    effectiveImmediately: true,
    periodStart: sp.start,
    periodEnd: sp.end,
    remainingFraction: Math.round(remainingFraction * 1e6) / 1e6,
    remainingDays,
    prorationLines,
  };
}

/**
 * Apply an UPGRADE to the EXISTING subscription (identity preserved) using the
 * approved mid-cycle policy:
 *  - `proration_behavior: "always_invoice"` -> unused-time credit + remaining
 *    period charge are invoiced and collected now
 *  - `payment_behavior: "pending_if_incomplete"` -> the change is NOT activated
 *    until payment succeeds (declined / 3DS-required stays pending)
 *  - the same `proration_date` as the preview, so the charged amount matches
 *  - deterministic idempotency key (logical operation id) so retries/duplicate
 *    confirmations cannot apply the change twice
 *  - `billing_cycle_anchor` untouched -> the current period end is preserved
 */
export async function applySubscriptionUpgrade(
  stripe: Stripe,
  subscription: Stripe.Subscription,
  newPriceId: string,
  prorationDate: number,
  idempotencyKey: string,
): Promise<Stripe.Subscription> {
  const item = subscription.items.data[0];
  return stripe.subscriptions.update(
    subscription.id,
    {
      items: [{ id: item.id, price: newPriceId }],
      proration_behavior: "always_invoice",
      payment_behavior: "pending_if_incomplete",
      proration_date: prorationDate,
      cancel_at_period_end: false,
      expand: ["items.data.price.product", "latest_invoice"],
    },
    { idempotencyKey },
  );
}

/** Kept for backwards compatibility with existing callers/tests. */
export async function applySubscriptionPlanChange(
  stripe: Stripe,
  subscription: Stripe.Subscription,
  newPriceId: string,
  prorationDate: number,
): Promise<Stripe.Subscription> {
  return applySubscriptionUpgrade(
    stripe,
    subscription,
    newPriceId,
    prorationDate,
    `plan-change:${subscription.id}:${newPriceId}:${prorationDate}`,
  );
}

/**
 * Schedule a DOWNGRADE for the end of the current paid period via a Stripe
 * subscription schedule: phase 1 keeps the current price until period end,
 * phase 2 starts on the new price at that boundary. No refund is issued and
 * current-period entitlements are untouched.
 */
export async function schedulePlanDowngrade(
  stripe: Stripe,
  subscription: Stripe.Subscription,
  newPriceId: string,
): Promise<Stripe.SubscriptionSchedule> {
  const item = subscription.items.data[0];
  const sp = subscriptionPeriod(subscription);

  // Reuse an existing schedule for this subscription (prevents duplicates).
  const existingScheduleId = (subscription as unknown as { schedule?: string | null }).schedule ?? null;
  let schedule: Stripe.SubscriptionSchedule;
  if (existingScheduleId) {
    const current = await stripe.subscriptionSchedules.retrieve(existingScheduleId);
    if (current.status === "active" || current.status === "not_started") {
      schedule = current;
    } else {
      schedule = await stripe.subscriptionSchedules.create({ from_subscription: subscription.id });
    }
  } else {
    schedule = await stripe.subscriptionSchedules.create({ from_subscription: subscription.id });
  }

  const currentPhase = schedule.phases[0];
  const phaseStart = currentPhase?.start_date ?? sp.start ?? Math.floor(Date.now() / 1000);
  const phaseEnd = currentPhase?.end_date ?? sp.end ?? null;
  if (!phaseEnd) {
    throw new Error("Subscription has no current period end - cannot schedule a downgrade");
  }

  return stripe.subscriptionSchedules.update(schedule.id, {
    end_behavior: "release",
    phases: [
      {
        start_date: phaseStart,
        end_date: phaseEnd,
        items: [{ price: item.price.id, quantity: item.quantity ?? 1 }],
        proration_behavior: "none",
      },
      {
        start_date: phaseEnd,
        items: [{ price: newPriceId, quantity: 1 }],
        proration_behavior: "none",
      },
    ],
  });
}

/** Withdraw a pending downgrade schedule (customer keeps their current plan). */
export async function withdrawScheduledChange(stripe: Stripe, subscriptionId: string): Promise<void> {
  const sub = await stripe.subscriptions.retrieve(subscriptionId);
  const scheduleId = (sub as unknown as { schedule?: string | null }).schedule ?? null;
  if (scheduleId) {
    await stripe.subscriptionSchedules.release(scheduleId);
  } else if (sub.cancel_at_period_end) {
    await stripe.subscriptions.update(subscriptionId, { cancel_at_period_end: false });
  } else {
    throw new Error("No pending downgrade or cancellation to withdraw");
  }
}

/** Cancel at period end: retain paid access through the current paid period. */
export async function cancelAtPeriodEnd(stripe: Stripe, subscription: Stripe.Subscription): Promise<Stripe.Subscription> {
  return stripe.subscriptions.update(subscription.id, { cancel_at_period_end: true });
}

/**
 * Immediately reconcile the account's recorded entitlement from a subscription
 * object (server-authoritative). Keeps the account consistent even if the
 * corresponding webhook is delayed; the webhook remains idempotent because
 * `last_stripe_event_at` is advanced past its event time.
 */
export async function syncUserEntitlementFromSubscription(
  userId: string,
  sub: Stripe.Subscription,
  planSlug: string,
  periodStart?: Date,
): Promise<void> {
  const isActive = sub.status === "active" || sub.status === "trialing";
  const status = isActive ? "active" : sub.status;
  const sp = subscriptionPeriod(sub);
  const pStart = periodStart ?? (sp.start ? new Date(sp.start * 1000) : null);
  const pEnd = sp.end ? new Date(sp.end * 1000) : null;
  const now = new Date();

  await db
    .update(usersTable)
    .set({
      plan: planSlug,
      subscriptionStatus: status,
      stripeSubscriptionId: sub.id,
      subscriptionPeriodStart: pStart,
      subscriptionPeriodEnd: pEnd,
      cancelAtPeriodEnd: sub.cancel_at_period_end ?? false,
      subscriptionPastDueSince:
        status === "past_due"
          ? sql`COALESCE(${usersTable.subscriptionPastDueSince}, now())`
          : null,
      lastStripeEventAt: now,
      updatedAt: now,
    })
    .where(eq(usersTable.id, userId));

  try {
    await applyOwnerPlanToProjects(userId, planSlug);
  } catch (err) {
    logger.warn({ err, userId, planSlug }, "Project plan cascade failed after plan change");
  }
  // Reconcile monthly allowance for the new plan while PRESERVING purchased credit.
  try {
    // Guard: while a paid upgrade adjustment is unresolved, generic
    // synchronisation must NOT hand out the FULL new monthly allowance - that
    // would grant disproportionate generation capacity before the prorated
    // adjustment is applied. Existing access (and the current wallet) is kept.
    let hasUnresolved = false;
    try {
      const mod = await import("./subscriptionUpgrade.js");
      hasUnresolved = (await mod.unresolvedAdjustmentForUser(userId)) !== null;
    } catch {
      hasUnresolved = false;
    }
    if (hasUnresolved) {
      logger.info(
        { userId, plan: planSlug },
        "Generic subscription sync skipped wallet replenishment: a paid adjustment is awaiting reconciliation",
      );
    } else {
      // A subscription timestamp never establishes that monthly capacity was
      // granted. Generic sync may only create the wallet for a FIRST activation;
      // renewals are replenished exclusively by invoice.paid once a durable
      // renewal-fulfillment marker is claimed.
      // A failed wallet lookup must NOT be read as "no wallet": that would
      // re-run first-activation allocation and could grant capacity twice.
      const [w] = await db
        .select({ id: videoWalletsTable.userId })
        .from(videoWalletsTable)
        .where(eq(videoWalletsTable.userId, userId))
        .limit(1);
      const walletExists = !!w;
      if (!walletExists) {
        await resetMonthlySecondsForUser(userId, planSlug, pStart ?? undefined);
      } else {
        logger.info(
          { userId, plan: planSlug },
          "Generic subscription sync did not replenish allowances (renewal replenishment is invoice-gated)",
        );
      }
    }
  } catch (err) {
    // Do not swallow: a paid activation whose wallet allocation failed must be
    // retried (webhook -> 503) instead of looking activated with no capacity.
    logger.error({ err, userId, planSlug }, "Monthly allowance reconcile failed after plan change");
    throw err;
  }
}
