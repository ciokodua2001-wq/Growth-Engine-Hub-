/**
 * The ONE authoritative subscription-adjustment service.
 *
 * Every path that can change a paid plan (customer confirmation, invoice.paid
 * webhook, pending_update_applied, the reconciliation worker) goes through
 * `executeQuotedUpgrade` / `applyAdjustmentEntitlements` / `recoverAdjustment`
 * so a paid adjustment is applied exactly once and can never be charged twice.
 *
 * Durability contract:
 *  1. the INTENDED adjustment (allowance maths + money expectation) is
 *     persisted BEFORE the Stripe call, keyed by a deterministic operation id;
 *  2. Stripe is called with that operation id as the idempotency key;
 *  3. the confirmed payment (invoice / payment intent) is persisted separately;
 *  4. entitlements (plan, projects, allowance override, wallet, ledger) are
 *     applied in ONE database transaction, guarded by `entitlement_applied_at`
 *     so a replay or a worker retry can never apply them twice;
 *  5. if step 4 fails, the account keeps its existing access and the worker
 *     retries step 4 only - it never re-executes step 2.
 */
import type Stripe from "stripe";
import { and, eq, isNull, sql } from "drizzle-orm";
import {
  db,
  projectsTable,
  subscriptionAdjustmentsTable,
  usersTable,
  videoWalletsTable,
} from "@workspace/db";
import { logger } from "./logger.js";
import { applyOwnerPlanToProjects } from "./planLimits.js";
import { upsertPeriodEntitlement, type AllowanceMap } from "./periodEntitlements.js";
import {
  applySubscriptionUpgrade,
  previewPlanChange,
  subscriptionPeriod,
  type ApprovedPrice,
} from "./subscriptionManagement.js";
import {
  buildAdjustmentOperationId,
  buildCapacityPreview,
  computeProratedAllowances,
  fullAllowanceMaps,
  getPeriodEntitlement,
  snapshotConsumption,
} from "./entitlementReconciliation.js";
import { computeQuotationAllowances, createQuotation, supersedeQuotation } from "./subscriptionQuotations.js";

// ── money helpers (never coerce a missing amount into a success) ──────────────
export function invoiceIsSettled(invoice: unknown): boolean {
  if (!invoice || typeof invoice !== "object") return false;
  const inv = invoice as {
    status?: string | null;
    paid?: boolean | null;
    amount_paid?: number | null;
    amount_due?: number | null;
  };
  if (inv.status === "paid") return true;
  if (inv.paid === true) return true;
  return false;
}

export function invoiceNeedsAction(invoice: unknown): boolean {
  if (!invoice || typeof invoice !== "object") return false;
  const inv = invoice as { status?: string | null; payment_intent?: unknown };
  const pi = (inv.payment_intent ?? null) as { status?: string | null } | null;
  return inv.status === "open" || pi?.status === "requires_action" || pi?.status === "requires_confirmation";
}

export function hostedInvoiceUrl(invoice: unknown): string | null {
  if (!invoice || typeof invoice !== "object") return null;
  const inv = invoice as { hosted_invoice_url?: string | null };
  return inv.hosted_invoice_url ?? null;
}

export function invoiceClientSecret(invoice: unknown): string | null {
  if (!invoice || typeof invoice !== "object") return null;
  const inv = invoice as { payment_intent?: unknown };
  const pi = (inv.payment_intent ?? null) as { client_secret?: string | null } | null;
  return pi?.client_secret ?? null;
}

/** A subscription change is confirmed only when Stripe really points at the new price. */
export function subscriptionNowOnPrice(sub: Stripe.Subscription, toPriceId: string): boolean {
  const pending = (sub as unknown as { pending_update?: unknown }).pending_update ?? null;
  if (pending) return false;
  return sub.items.data[0]?.price?.id === toPriceId;
}

// ── pre-execution checks (correction 6) ───────────────────────────────────────
export interface PreflightProblem {
  code: string;
  message: string;
  requiresAction?: boolean;
}

export interface PreflightResult {
  ok: boolean;
  problems: PreflightProblem[];
  outstandingInvoiceId?: string | null;
  hostedInvoiceUrl?: string | null;
  pendingUpdate?: boolean;
  scheduledChange?: boolean;
  cancelAtPeriodEnd?: boolean;
}

/**
 * Validate everything that could make an in-period proration credit unfair or
 * unsafe: unpaid invoices (a credit against time that has not been paid for),
 * a pending subscription update, a scheduled downgrade/cancellation, a
 * non-payable subscription status, and multiple live subscriptions.
 */
export async function preflightSubscriptionChange(params: {
  stripe: Stripe;
  subscription: Stripe.Subscription;
  customerId: string;
  liveSubscriptions: Stripe.Subscription[];
}): Promise<PreflightResult> {
  const { stripe, subscription, customerId, liveSubscriptions } = params;
  const problems: PreflightProblem[] = [];

  if (liveSubscriptions.length > 1) {
    problems.push({
      code: "multiple_subscriptions",
      message:
        "Your account has more than one active subscription. Please contact support so we can resolve this before changing plans - you will not be charged twice.",
    });
  }

  const status = subscription.status;
  if (!["active", "trialing"].includes(status)) {
    problems.push({
      code: `subscription_${status}`,
      message:
        "Your current subscription is not in a payable state. Please settle the outstanding payment first - your plan has not been changed.",
      requiresAction: status === "past_due" || status === "incomplete",
    });
  }

  const pendingUpdate = (subscription as unknown as { pending_update?: unknown }).pending_update ?? null;
  if (pendingUpdate) {
    problems.push({
      code: "pending_update",
      message:
        "A previous plan change is still waiting on payment confirmation. Complete that payment (or wait for it to expire) before starting a new change.",
      requiresAction: true,
    });
  }

  const scheduleId = (subscription as unknown as { schedule?: string | null }).schedule ?? null;
  if (scheduleId) {
    problems.push({
      code: "scheduled_change",
      message:
        "You already have a scheduled plan change. Withdraw it first, then start the new change.",
      requiresAction: true,
    });
  }

  if (subscription.cancel_at_period_end) {
    problems.push({
      code: "cancel_at_period_end",
      message:
        "Your subscription is set to cancel at the end of the period. Withdraw the cancellation first, then change plans.",
      requiresAction: true,
    });
  }

  // Outstanding invoices: never credit time that has not been paid for.
  // FAIL CLOSED: if authoritative verification is unavailable we refuse the
  // upgrade rather than risk crediting time that has not actually been paid.
  let outstandingInvoiceId: string | null = null;
  let hostedUrl: string | null = null;
  try {
    const open: Array<{ id: string; hosted_invoice_url?: string | null }> = [];
    // Subscription-specific filtering, paginated, supporting BOTH the legacy
    // top-level `subscription` reference and the current
    // `parent.subscription_details.subscription` structure.
    let startingAfter: string | undefined;
    for (let page = 0; page < 5; page++) {
      const res = await stripe.invoices.list({
        customer: customerId,
        status: "open",
        limit: 100,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      });
      const batch = (res.data ?? []) as Array<unknown>;
      for (const raw of batch) {
        const inv = raw as {
          id: string;
          hosted_invoice_url?: string | null;
          subscription?: string | { id: string } | null;
          parent?: { subscription_details?: { subscription?: string | null } | null } | null;
        };
        const subRef =
          typeof inv.subscription === "string"
            ? inv.subscription
            : inv.subscription?.id ??
              inv.parent?.subscription_details?.subscription ??
              null;
        if (subRef === subscription.id || subRef === null) open.push(inv);
      }
      if (!(res as { has_more?: boolean }).has_more) break;
      startingAfter = batch.length ? (batch[batch.length - 1] as { id: string }).id : undefined;
      if (!startingAfter) break;
    }
    if (open.length > 0) {
      outstandingInvoiceId = open[0].id;
      hostedUrl = open[0].hosted_invoice_url ?? null;
      problems.push({
        code: "outstanding_invoice",
        message:
          "You have an unpaid invoice on this subscription. Please settle it first - the upgrade cannot credit time that has not been paid for.",
        requiresAction: true,
      });
    }
  } catch (err) {
    logger.error({ err, customerId }, "Preflight: outstanding-invoice verification unavailable - upgrade blocked (fail closed)");
    return {
      ok: false,
      problems: [
        {
          code: "invoice_verification_unavailable",
          message:
            "We could not verify your billing status with our payment provider just now, so the upgrade has not been started. Nothing was charged - please try again in a few minutes.",
        },
      ],
    };
  }

  return {
    ok: problems.length === 0,
    problems,
    outstandingInvoiceId,
    hostedInvoiceUrl: hostedUrl,
    pendingUpdate: !!pendingUpdate,
    scheduledChange: !!scheduleId,
    cancelAtPeriodEnd: subscription.cancel_at_period_end,
  };
}

// ── intent snapshot ──────────────────────────────────────────────────────────
export interface AdjustmentIntent {
  quotationId: string;
  fromPlan: string;
  toPlan: string;
  periodStartMs: number | null;
  periodEndMs: number | null;
  effectiveAtMs: number;
  remainingFraction: number;
  adjustedAllowances: AllowanceMap;
  previousAllowances: AllowanceMap;
  consumed: Record<string, number>;
  purchased: Record<string, number>;
  expectedAmountCents: number;
  currency: string;
  videoAdjustedSeconds: number | null;
}

export async function buildAdjustmentIntent(params: {
  userId: string;
  quotationId: string;
  fromPlan: string;
  toPlan: string;
  periodStart: Date | null;
  periodEnd: Date | null;
  effectiveAt: Date;
  expectedAmountCents: number;
  currency: string;
}): Promise<AdjustmentIntent> {
  const { periodStart, periodEnd } = params;
  const calc =
    periodStart && periodEnd
      ? await computeQuotationAllowances({
          userId: params.userId,
          fromPlan: params.fromPlan,
          toPlan: params.toPlan,
          periodStart,
          periodEnd,
          effectiveAt: params.effectiveAt,
        })
      : null;
  const { consumed, purchased } = periodStart
    ? await snapshotConsumption(params.userId, periodStart)
    : { consumed: {}, purchased: {} };

  const adjusted = (calc?.allowances ?? {}) as AllowanceMap;
  const video = adjusted["video_seconds"]?.adjusted;

  return {
    quotationId: params.quotationId,
    fromPlan: params.fromPlan,
    toPlan: params.toPlan,
    periodStartMs: periodStart ? periodStart.getTime() : null,
    periodEndMs: periodEnd ? periodEnd.getTime() : null,
    effectiveAtMs: params.effectiveAt.getTime(),
    remainingFraction: calc?.fraction ?? 0,
    adjustedAllowances: adjusted,
    previousAllowances: (calc?.previous ?? {}) as AllowanceMap,
    consumed,
    purchased,
    expectedAmountCents: params.expectedAmountCents,
    currency: params.currency,
    videoAdjustedSeconds: video === null || video === undefined ? null : Math.floor(video as number),
  };
}

// ── the atomic application step ──────────────────────────────────────────────
export type ApplyResult = { applied: boolean; alreadyApplied: boolean };

/**
 * Apply a PAID adjustment's entitlements exactly once, transactionally:
 * allowance override + account plan/period + project cascade + wallet + ledger.
 * Guarded by `entitlement_applied_at` under a row lock, so a webhook, a route
 * and the worker can all call it concurrently and only one wins.
 */
export async function applyAdjustmentEntitlements(operationId: string): Promise<ApplyResult> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(subscriptionAdjustmentsTable)
      .where(eq(subscriptionAdjustmentsTable.operationId, operationId))
      .for("update");

    if (!row) throw new Error(`adjustment ${operationId} not found`);
    if (row.entitlementAppliedAt) return { applied: true, alreadyApplied: true };

    const intent = (row.intent ?? null) as AdjustmentIntent | null;
    const adjusted = (intent?.adjustedAllowances ?? (row.adjustedAllowances as AllowanceMap | null)) ?? {};
    const periodStartMs = intent?.periodStartMs ?? (row.billingPeriodStart ? new Date(row.billingPeriodStart).getTime() : null);
    const periodEndMs = intent?.periodEndMs ?? (row.billingPeriodEnd ? new Date(row.billingPeriodEnd).getTime() : null);
    const periodStart = periodStartMs ? new Date(periodStartMs) : null;
    const periodEnd = periodEndMs ? new Date(periodEndMs) : null;

    if (!periodStart) {
      throw new Error(`adjustment ${operationId} has no billing period to apply against`);
    }

    // 1. prorated in-period allowance override (read by every quota resolver)
    await upsertPeriodEntitlement(
      {
        userId: row.userId,
        periodStart,
        periodEnd,
        plan: row.toPlan,
        allowances: adjusted,
      },
      tx as unknown as typeof db,
    );

    // 2. account plan + billing period
    await tx
      .update(usersTable)
      .set({
        plan: row.toPlan,
        subscriptionStatus: "active",
        subscriptionPeriodStart: periodStart,
        ...(periodEnd ? { subscriptionPeriodEnd: periodEnd } : {}),
        cancelAtPeriodEnd: false,
        updatedAt: new Date(),
      })
      .where(eq(usersTable.id, row.userId));

    // 3. project-level inheritance (never leave projects on the old plan)
    await tx
      .update(projectsTable)
      .set({ plan: row.toPlan })
      .where(and(eq(projectsTable.ownerId, row.userId), isNull(projectsTable.deletedAt)));

    // 4. wallet: prorated INCLUDED seconds only. Consumption and purchased
    //    credits are preserved exactly as they are.
    const videoAdjusted = intent?.videoAdjustedSeconds ??
      (adjusted["video_seconds"]?.adjusted === null || adjusted["video_seconds"]?.adjusted === undefined
        ? null
        : Math.floor(adjusted["video_seconds"]!.adjusted as number));

    if (videoAdjusted !== null) {
      await tx
        .update(videoWalletsTable)
        .set({
          plan: row.toPlan,
          monthlyVideoSeconds: Math.max(0, videoAdjusted),
          billingPeriodStart: periodStart,
        })
        .where(eq(videoWalletsTable.userId, row.userId));
    } else {
      await tx
        .update(videoWalletsTable)
        .set({ plan: row.toPlan, billingPeriodStart: periodStart })
        .where(eq(videoWalletsTable.userId, row.userId));
    }

    // 5. ledger: one durable, applied record
    const now = new Date();
    await tx
      .update(subscriptionAdjustmentsTable)
      .set({
        status: "applied",
        reconciliationStatus: "reconciled",
        entitlementAppliedAt: now,
        paymentConfirmedAt: row.paymentConfirmedAt ?? now,
        adjustedAllowances: adjusted as unknown as Record<string, unknown>,
        failureReason: null,
        nextAttemptAt: null,
        updatedAt: now,
      })
      .where(eq(subscriptionAdjustmentsTable.id, row.id));

    return { applied: true, alreadyApplied: false };
  });
}

// ── durable intent persistence ────────────────────────────────────────────────
export async function persistAdjustmentIntent(params: {
  operationId: string;
  userId: string;
  stripeCustomerId: string;
  subscriptionId: string;
  subscriptionItemId: string;
  fromPlan: string;
  toPlan: string;
  fromPriceId: string;
  toPriceId: string;
  quotationId: string;
  intent: AdjustmentIntent;
  amountPreviewed: number;
  currency: string;
}): Promise<{ created: boolean; alreadyApplied: boolean }> {
  const now = new Date();
  const inserted = await db
    .insert(subscriptionAdjustmentsTable)
    .values({
      operationId: params.operationId,
      userId: params.userId,
      stripeCustomerId: params.stripeCustomerId,
      stripeSubscriptionId: params.subscriptionId,
      stripeSubscriptionItemId: params.subscriptionItemId,
      fromPlan: params.fromPlan,
      toPlan: params.toPlan,
      fromPriceId: params.fromPriceId,
      toPriceId: params.toPriceId,
      billingPeriodStart: params.intent.periodStartMs ? new Date(params.intent.periodStartMs) : null,
      billingPeriodEnd: params.intent.periodEndMs ? new Date(params.intent.periodEndMs) : null,
      effectiveAt: new Date(params.intent.effectiveAtMs),
      prorationTimestamp: Math.floor(params.intent.effectiveAtMs / 1000),
      remainingFraction: String(params.intent.remainingFraction),
      previousAllowances: params.intent.previousAllowances as unknown as Record<string, unknown>,
      adjustedAllowances: params.intent.adjustedAllowances as unknown as Record<string, unknown>,
      consumedAtUpgrade: params.intent.consumed as unknown as Record<string, unknown>,
      purchasedAtUpgrade: params.intent.purchased as unknown as Record<string, unknown>,
      quotationId: params.quotationId,
      intent: params.intent as unknown as Record<string, unknown>,
      amountPreviewed: params.amountPreviewed,
      currency: params.currency,
      status: "executing",
      reconciliationStatus: "pending",
      nextAttemptAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing({ target: subscriptionAdjustmentsTable.operationId })
    .returning({ id: subscriptionAdjustmentsTable.id });

  if (inserted.length > 0) return { created: true, alreadyApplied: false };

  const [existing] = await db
    .select({ status: subscriptionAdjustmentsTable.status, entitlementAppliedAt: subscriptionAdjustmentsTable.entitlementAppliedAt })
    .from(subscriptionAdjustmentsTable)
    .where(eq(subscriptionAdjustmentsTable.operationId, params.operationId));
  return { created: false, alreadyApplied: !!existing?.entitlementAppliedAt || existing?.status === "applied" };
}

export async function markAdjustmentPaymentConfirmed(params: {
  operationId: string;
  invoiceId: string | null;
  paymentIntentId: string | null;
  amountCharged: number | null;
}): Promise<void> {
  await db
    .update(subscriptionAdjustmentsTable)
    .set({
      paymentConfirmedAt: new Date(),
      stripeInvoiceId: params.invoiceId,
      stripePaymentIntentId: params.paymentIntentId,
      amountCharged: params.amountCharged,
      status: "paid_unreconciled",
      reconciliationStatus: "pending",
      nextAttemptAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(subscriptionAdjustmentsTable.operationId, params.operationId));
}

// ── recovery ─────────────────────────────────────────────────────────────────
export type RecoveryOutcome =
  | { outcome: "applied"; alreadyApplied: boolean }
  | { outcome: "still_pending"; nextAttemptAt: Date }
  | { outcome: "abandoned"; reason: string }
  | { outcome: "failed"; reason: string };

const MAX_RECOVERY_ATTEMPTS = 12;

/** Exponential backoff, capped at 30 minutes. */
export function backoffMs(attempts: number): number {
  return Math.min(30 * 60 * 1000, 30_000 * Math.pow(2, Math.max(0, attempts - 1)));
}

/**
 * Recover ONE adjustment from Stripe's authoritative state. Never initiates a
 * new charge: it only reads the subscription + invoice that the original
 * request already created, then applies the stored intent.
 */
export async function recoverAdjustment(
  row: typeof subscriptionAdjustmentsTable.$inferSelect,
  stripe: Stripe,
): Promise<RecoveryOutcome> {
  const attempts = (row.attempts ?? 0) + 1;
  const stamp = async (patch: Partial<typeof subscriptionAdjustmentsTable.$inferInsert>) => {
    await db
      .update(subscriptionAdjustmentsTable)
      .set({ attempts, lastAttemptAt: new Date(), updatedAt: new Date(), ...patch })
      .where(eq(subscriptionAdjustmentsTable.id, row.id));
  };

  if (row.entitlementAppliedAt) {
    return { outcome: "applied", alreadyApplied: true };
  }

  if (attempts > MAX_RECOVERY_ATTEMPTS) {
    await stamp({ status: "needs_attention", failureReason: "max_recovery_attempts", nextAttemptAt: null });
    logger.error({ operationId: row.operationId, userId: row.userId }, "Adjustment recovery exceeded attempt budget - needs owner attention");
    return { outcome: "abandoned", reason: "max_recovery_attempts" };
  }

  let sub: Stripe.Subscription | null = null;
  try {
    sub = await stripe.subscriptions.retrieve(row.stripeSubscriptionId, { expand: ["latest_invoice"] });
  } catch (err) {
    const wait = backoffMs(attempts);
    await stamp({ nextAttemptAt: new Date(Date.now() + wait), failureReason: `stripe_retrieve_failed` });
    logger.warn({ err, operationId: row.operationId }, "Recovery: could not retrieve subscription from Stripe - will retry");
    return { outcome: "still_pending", nextAttemptAt: new Date(Date.now() + wait) };
  }

  const latestInvoice = (sub as unknown as { latest_invoice?: unknown }).latest_invoice ?? null;
  const invoiceObj = latestInvoice && typeof latestInvoice === "object" ? (latestInvoice as { id?: string }) : null;
  const invoiceMatches = !!invoiceObj?.id && (!row.stripeInvoiceId || invoiceObj.id === row.stripeInvoiceId);

  // Payment authority: delegate to the SAME strict correlation used by the
  // webhook path. There is no weaker recovery-only check: an unrelated latest
  // invoice can never fulfil a pending adjustment, and a missing stored invoice
  // id is recovered only when the invoice independently proves itself.
  if (invoiceIsSettled(latestInvoice) && invoiceObj?.id) {
    try {
      const settled = await settlePaidAdjustment({
        stripe,
        invoiceId: invoiceObj.id,
        subscriptionId: row.stripeSubscriptionId,
        expectedOperationId: row.operationId,
      });
      // Identity binding: the adjustment resolved must be THIS operation. A
      // different valid adjustment on the same subscription must never make the
      // worker report this outstanding operation as applied.
      if (settled.reason === "operation_identity_mismatch") {
        logger.warn(
          { recovering: row.operationId, invoiceId: invoiceObj.id },
          "Recovery: invoice belongs to a different adjustment - this operation stays open",
        );
        return { outcome: "still_pending", nextAttemptAt: new Date(Date.now() + backoffMs(attempts)) };
      }
      if (settled.found && settled.applied) {
        logger.info({ operationId: row.operationId, userId: row.userId }, "Recovery: paid adjustment applied via strict correlation");
        return { outcome: "applied", alreadyApplied: settled.alreadyApplied };
      }
      if (settled.found && !settled.applied) {
        const wait = backoffMs(attempts);
        await stamp({ nextAttemptAt: new Date(Date.now() + wait), reconciliationStatus: "pending" });
        return { outcome: "still_pending", nextAttemptAt: new Date(Date.now() + wait) };
      }
      logger.warn(
        { operationId: row.operationId, invoiceId: invoiceObj.id, reason: settled.reason },
        "Recovery: latest invoice does not correlate with this adjustment - not applying",
      );
    } catch (err) {
      const wait = backoffMs(attempts);
      await stamp({ nextAttemptAt: new Date(Date.now() + wait), reconciliationStatus: "pending", failureReason: "apply_failed" });
      logger.error({ err, operationId: row.operationId }, "Recovery: settlement attempt failed - will retry (no new charge)");
      return { outcome: "still_pending", nextAttemptAt: new Date(Date.now() + wait) };
    }
  }

  // Still awaiting customer authentication / payment, or the pending update
  // expired without payment.
  const pendingUpdate = (sub as unknown as { pending_update?: unknown }).pending_update ?? null;
  if (pendingUpdate || invoiceNeedsAction(latestInvoice)) {
    const created = new Date(row.createdAt).getTime();
    const expiredWindow = Date.now() - created > 24 * 3600 * 1000;
    if (expiredWindow && attempts >= 6) {
      await stamp({ status: "abandoned", failureReason: "authentication_abandoned", nextAttemptAt: null });
      logger.info({ operationId: row.operationId, userId: row.userId }, "Recovery: pending payment abandoned by customer");
      return { outcome: "abandoned", reason: "authentication_abandoned" };
    }
    const wait = backoffMs(attempts);
    await stamp({
      nextAttemptAt: new Date(Date.now() + wait),
      hostedInvoiceUrl: hostedInvoiceUrl(latestInvoice) ?? row.hostedInvoiceUrl,
      status: row.paymentConfirmedAt ? row.status : "payment_required",
    });
    return { outcome: "still_pending", nextAttemptAt: new Date(Date.now() + wait) };
  }

  // Stripe no longer shows the destination price and nothing was settled.
  if (!subscriptionNowOnPrice(sub, row.toPriceId) && !invoiceIsSettled(latestInvoice)) {
    if (attempts >= 3) {
      await stamp({ status: "failed", failureReason: "subscription_change_not_applied", nextAttemptAt: null });
      logger.info({ operationId: row.operationId }, "Recovery: change never took effect on Stripe - closed as failed");
      return { outcome: "failed", reason: "subscription_change_not_applied" };
    }
    const wait = backoffMs(attempts);
    await stamp({ nextAttemptAt: new Date(Date.now() + wait) });
    return { outcome: "still_pending", nextAttemptAt: new Date(Date.now() + wait) };
  }

  const wait = backoffMs(attempts);
  await stamp({ nextAttemptAt: new Date(Date.now() + wait) });
  return { outcome: "still_pending", nextAttemptAt: new Date(Date.now() + wait) };
}

/**
 * Apply a paid adjustment reported by a webhook (invoice.paid /
 * pending_update_applied). Resolves the adjustment either by invoice id or by
 * the deterministic operation id, then applies the stored intent exactly once.
 */
/**
 * Apply a paid adjustment reported by a webhook (invoice.paid /
 * pending_update_applied).
 *
 * STRICT correlation. A payment may only ever fulfil the adjustment it actually
 * paid for. The incoming invoice is re-fetched from Stripe and verified against
 * the adjustment: same customer, same subscription, same currency, same amount,
 * the same billing period, the intended destination price actually applied on
 * the subscription, and a settled invoice status. There is NO fallback that
 * picks "the newest unapplied adjustment on this subscription" - an unrelated
 * invoice can never fulfil a different upgrade, and a previously bound invoice
 * id is never overwritten.
 */
export async function settlePaidAdjustment(params: {
  stripe: Stripe;
  invoiceId: string | null;
  subscriptionId?: string | null;
  paymentIntentId?: string | null;
  amountPaid?: number | null;
  /** Recovery calls bind to the exact operation they are resolving. */
  expectedOperationId?: string | null;
}): Promise<{ found: boolean; applied: boolean; alreadyApplied: boolean; operationId?: string; reason?: string }> {
  const { stripe, invoiceId } = params;
  if (!invoiceId) return { found: false, applied: false, alreadyApplied: false, reason: "no_invoice_id" };

  // 1. authoritative invoice from Stripe
  let invoice: Record<string, unknown>;
  try {
    invoice = (await stripe.invoices.retrieve(invoiceId)) as unknown as Record<string, unknown>;
  } catch (err) {
    logger.warn({ err, invoiceId }, "settlePaidAdjustment: invoice could not be retrieved - refusing to settle");
    return { found: false, applied: false, alreadyApplied: false, reason: "invoice_unavailable" };
  }
  if (!invoiceIsSettled(invoice)) {
    return { found: false, applied: false, alreadyApplied: false, reason: "invoice_not_settled" };
  }

  const inv = invoice as {
    customer?: string | null;
    currency?: string | null;
    amount_paid?: number | null;
    billing_reason?: string | null;
    subscription?: string | { id: string } | null;
    parent?: { subscription_details?: { subscription?: string | null } | null } | null;
    lines?: {
      data?: Array<{
        period?: { start?: number | null; end?: number | null } | null;
        price?: { id?: string } | string | null;
        pricing?: { price_details?: { price?: string | null } | null } | null;
        parent?: { subscription_item_details?: { price?: string | { id?: string } | null } | null } | null;
        amount?: number | null;
        proration?: boolean | null;
      }>;
      has_more?: boolean;
    } | null;
  };
  // Prices referenced by this invoice's lines - independent Stripe evidence of
  // WHAT was actually charged for.
  // Price identity must be read from every shape Stripe uses: flat price,
  // pricing.price_details, and the nested parent.subscription_item_details
  // shape returned by newer API versions for proration lines.
  const priceOfLine = (line: {
    price?: { id?: string } | string | null;
    pricing?: { price_details?: { price?: string | null } | null } | null;
    parent?: { subscription_item_details?: { price?: string | { id?: string } | null } | null } | null;
  } | null | undefined): string | null => {
    const p = line?.price;
    if (typeof p === "string") return p;
    if (p && typeof p === "object" && p.id) return p.id;
    const nested = line?.pricing?.price_details?.price;
    if (typeof nested === "string" && nested) return nested;
    const parentPrice = line?.parent?.subscription_item_details?.price;
    if (typeof parentPrice === "string" && parentPrice) return parentPrice;
    if (parentPrice && typeof parentPrice === "object" && parentPrice.id) return parentPrice.id;
    return null;
  };
  const invPriceIds = new Set<string>();
  for (const line of inv.lines?.data ?? []) {
    const pid = priceOfLine(line);
    if (pid) invPriceIds.add(pid);
  }
  const customerId = inv.customer ?? null;
  const subId =
    typeof inv.subscription === "string"
      ? inv.subscription
      : inv.subscription?.id ?? inv.parent?.subscription_details?.subscription ?? null;
  if (!subId) return { found: false, applied: false, alreadyApplied: false, reason: "invoice_not_subscription" };
  if (params.subscriptionId && params.subscriptionId !== subId) {
    return { found: false, applied: false, alreadyApplied: false, reason: "subscription_mismatch" };
  }
  // NOTE: a proration line's period starts at the PRORATION timestamp and ends
  // at the subscription billing-period end. It is NOT the billing-period start.
  // Comparing lines[0].period.start against the period start rejected every
  // genuine mid-cycle upgrade, so the two concepts are validated separately:
  //   - billing period  -> against the authoritative subscription + persisted row
  //   - proration start -> against the approved proration timestamp on the row
  const idOf = (v: unknown): string | null => {
    if (typeof v === "string") return v;
    if (v && typeof v === "object" && typeof (v as { id?: string }).id === "string") return (v as { id: string }).id;
    return null;
  };

  // 2. candidate adjustments: an exact invoice binding, otherwise rows created
  //    before the invoice id could be persisted (interrupted write).
  let rows = await db
    .select()
    .from(subscriptionAdjustmentsTable)
    .where(eq(subscriptionAdjustmentsTable.stripeInvoiceId, invoiceId))
    .limit(1);
  let boundByExactId = rows.length > 0;

  if (rows.length === 0) {
    rows = await db
      .select()
      .from(subscriptionAdjustmentsTable)
      .where(
        and(
          eq(subscriptionAdjustmentsTable.stripeSubscriptionId, subId),
          isNull(subscriptionAdjustmentsTable.stripeInvoiceId),
          isNull(subscriptionAdjustmentsTable.entitlementAppliedAt),
          sql`${subscriptionAdjustmentsTable.status} in ('executing','payment_required','payment_confirmed')`,
        ),
      )
      .orderBy(sql`${subscriptionAdjustmentsTable.createdAt} desc`)
      .limit(5);
  }
  if (rows.length === 0) return { found: false, applied: false, alreadyApplied: false, reason: "no_matching_adjustment" };

  // 3. the subscription must authoritatively be on the destination price
  let sub: Stripe.Subscription | null = null;
  try {
    sub = await stripe.subscriptions.retrieve(subId);
  } catch (err) {
    logger.warn({ err, subscriptionId: subId }, "settlePaidAdjustment: subscription unavailable - waiting");
    return { found: false, applied: false, alreadyApplied: false, reason: "subscription_unavailable" };
  }
  const pendingUpdate = (sub as unknown as { pending_update?: unknown }).pending_update ?? null;

  let matched: typeof subscriptionAdjustmentsTable.$inferSelect | null = null;
  for (const row of rows) {
    // never overwrite a different invoice binding
    if (row.stripeInvoiceId && row.stripeInvoiceId !== invoiceId) continue;
    if (customerId && row.stripeCustomerId && row.stripeCustomerId !== customerId) continue;
    if (row.stripeSubscriptionId !== subId) continue;
    if (row.currency && inv.currency && row.currency !== inv.currency) continue;
    // amount must match the quoted expectation (a genuinely $0 quoted upgrade
    // settles at $0; anything else must match exactly)
    if (
      typeof inv.amount_paid === "number" &&
      typeof row.amountPreviewed === "number" &&
      inv.amount_paid !== row.amountPreviewed
    ) {
      continue;
    }
    // Stripe must have actually applied the intended change (and not still be
    // waiting on a pending update) before payment can entitle it
    if (pendingUpdate) continue;
    if (!subscriptionNowOnPrice(sub, row.toPriceId)) continue;

    // ---- billing period vs proration period (validated separately) ----
    const subItem = (sub as unknown as {
      items?: { data?: Array<{ current_period_start?: number | null; current_period_end?: number | null }> };
    }).items?.data?.[0];
    const subPeriodStart = subItem?.current_period_start ?? null;
    const subPeriodEnd = subItem?.current_period_end ?? null;
    const rowPeriodStart =
      row.billingPeriodStart ? Math.floor(new Date(row.billingPeriodStart).getTime() / 1000) : null;

    // (a) the persisted adjustment's billing period must be the subscription's
    //     current authoritative billing period
    if (subPeriodStart !== null && rowPeriodStart !== null && subPeriodStart !== rowPeriodStart) continue;

    // (b) the DESTINATION-price line must exist and prove the proration window
    // The persisted intent records the approved proration timestamp as epoch
    // milliseconds under effectiveAtMs (older rows: effectiveAt ISO/seconds).
    const intent = (row as unknown as {
      intent?: { effectiveAtMs?: number | null; effectiveAt?: string | number | null; periodStartMs?: number | null };
    }).intent ?? null;
    const toSeconds = (v: string | number | null | undefined): number | null => {
      if (v == null) return null;
      if (typeof v === "number") return v > 1e11 ? Math.floor(v / 1000) : Math.floor(v);
      const t = new Date(v).getTime();
      return Number.isFinite(t) ? Math.floor(t / 1000) : null;
    };
    const approvedProration =
      toSeconds(intent?.effectiveAtMs) ?? toSeconds(intent?.effectiveAt) ?? null;
    const destLines = (inv.lines?.data ?? []).filter((l) => priceOfLine(l) === row.toPriceId);
    if (invPriceIds.size > 0 && destLines.length === 0) continue;

    if (destLines.length > 0) {
      const dest = destLines[destLines.length - 1]!;
      const dStart = dest.period?.start ?? null;
      const dEnd = dest.period?.end ?? null;
      // end must be the subscription billing-period end
      if (dEnd !== null && subPeriodEnd !== null && dEnd !== subPeriodEnd) continue;
      // start must be the approved proration timestamp, or the period start for
      // a non-prorated (full-period) charge
      const acceptable = new Set<number>();
      if (approvedProration !== null) acceptable.add(approvedProration);
      if (rowPeriodStart !== null) acceptable.add(rowPeriodStart);
      if (dStart !== null && acceptable.size > 0 && !acceptable.has(dStart)) continue;
    }

    if (!boundByExactId) {
      // Interrupted write before the invoice id was persisted: the invoice must
      // independently prove it IS this adjustment's invoice - it must be a
      // mid-cycle update invoice, it must be the subscription's latest invoice,
      // and it must charge for the destination price. Subscription identity and
      // matching numbers alone are NOT enough.
      // latest_invoice may be an expanded object OR a bare id string
      const latestId = idOf((sub as unknown as { latest_invoice?: unknown }).latest_invoice);
      if (inv.billing_reason !== "subscription_update") continue;
      if (latestId !== invoiceId) continue;
      if (!invPriceIds.has(row.toPriceId)) continue;
    }

    matched = row;
    break;
  }

  if (!matched) {
    logger.warn(
      { invoiceId, subscriptionId: subId, candidates: rows.length, pendingUpdate: !!pendingUpdate },
      "settlePaidAdjustment: invoice does not correlate with any adjustment - refused",
    );
    return { found: false, applied: false, alreadyApplied: false, reason: "no_correlated_adjustment" };
  }

  // Identity gate BEFORE any mutation: a recovery attempt bound to operation A
  // must never apply, reverse or close operation B.
  if (params.expectedOperationId && matched.operationId !== params.expectedOperationId) {
    logger.warn(
      { expected: params.expectedOperationId, matched: matched.operationId, invoiceId },
      "settlePaidAdjustment: invoice correlates to a different operation than the one being recovered - refusing",
    );
    return { found: false, applied: false, alreadyApplied: false, reason: "operation_identity_mismatch" };
  }

  if (matched.entitlementAppliedAt) {
    return { found: true, applied: true, alreadyApplied: true, operationId: matched.operationId };
  }

  await db
    .update(subscriptionAdjustmentsTable)
    .set({
      paymentConfirmedAt: matched.paymentConfirmedAt ?? new Date(),
      stripeInvoiceId: boundByExactId ? matched.stripeInvoiceId : invoiceId,
      stripePaymentIntentId:
        typeof invoice.payment_intent === "string"
          ? invoice.payment_intent
          : (invoice.payment_intent as { id?: string } | null)?.id ?? matched.stripePaymentIntentId,
      amountCharged: typeof inv.amount_paid === "number" ? inv.amount_paid : matched.amountCharged,
      updatedAt: new Date(),
    })
    .where(eq(subscriptionAdjustmentsTable.id, matched.id));

  const res = await applyAdjustmentEntitlements(matched.operationId);
  return { found: true, applied: res.applied, alreadyApplied: res.alreadyApplied, operationId: matched.operationId };
}

// ── quote → execute (customer-confirmed upgrade) ──────────────────────────────
export type UpgradeExecutionOutcome =
  | {
      kind: "applied";
      plan: string;
      previousPlan: string | null;
      dueTodayCents: number;
      amountChargedCents: number;
      invoiceId: string | null;
      renewalDate: string | null;
      nextRenewalCents: number;
      allowances: AllowanceMap;
      remainingFraction: number;
      operationId: string;
      alreadyApplied: boolean;
    }
  | { kind: "requote"; quotationId: string; amountDueCents: number; reason: string }
  | {
      kind: "pending";
      operationId: string;
      hostedInvoiceUrl: string | null;
      clientSecret: string | null;
      invoiceId: string | null;
      planUnchanged: string | null;
      targetPlan: string;
    }
  | { kind: "payment_failed"; operationId: string; message: string; planUnchanged: string | null }
  | { kind: "blocked"; code: string; message: string; problems: PreflightProblem[] };

/** Execute a customer-confirmed, server-generated quotation. */
export async function executeQuotedUpgrade(params: {
  stripe: Stripe;
  userId: string;
  customerId: string;
  subscription: Stripe.Subscription;
  liveSubscriptions: Stripe.Subscription[];
  approved: ApprovedPrice;
  quotation: {
    id: string;
    fromPlan: string;
    toPlan: string;
    fromPriceId: string;
    toPriceId: string;
    stripeSubscriptionItemId: string;
    prorationTimestamp: number;
    amountDueCents: number;
    periodStartSec?: number | null;
    periodEndSec?: number | null;
  };
}): Promise<UpgradeExecutionOutcome> {
  const { stripe, userId, customerId, subscription, approved, quotation } = params;
  const item = subscription.items.data[0];

  // Revalidate the financial basis before doing anything.
  const preflight = await preflightSubscriptionChange({
    stripe,
    subscription,
    customerId,
    liveSubscriptions: params.liveSubscriptions,
  });
  if (!preflight.ok) {
    return {
      kind: "blocked",
      code: preflight.problems[0]?.code ?? "preflight_failed",
      message: preflight.problems[0]?.message ?? "This change cannot be applied right now.",
      problems: preflight.problems,
    };
  }

  if (item?.price?.id !== quotation.fromPriceId) {
    return {
      kind: "blocked",
      code: "subscription_changed",
      message: "Your subscription changed after this quote was created. Please refresh and review the new amount.",
      problems: [{ code: "subscription_changed", message: "Subscription price changed after quotation." }],
    };
  }

  // Re-price at the SAME proration timestamp the quotation fixed.
  const preview = await previewPlanChange(stripe, customerId, subscription, approved, quotation.prorationTimestamp);
  if (preview.dueTodayCents !== quotation.amountDueCents) {
    const fresh = await createQuotation({
      userId,
      stripeCustomerId: customerId,
      subscription,
      newPriceId: approved.priceId,
      newPlan: approved.planSlug,
      currency: approved.currency,
      currentPlan: quotation.fromPlan,
      unitAmount: approved.unitAmount,
      periodStart: quotation.periodStartSec ?? null,
      periodEnd: quotation.periodEndSec ?? null,
      direction: "upgrade",
      preview: null,
      prorationDate: Math.floor(Date.now() / 1000),
    });
    await supersedeQuotation(quotation.id, fresh.id);
    return {
      kind: "requote",
      quotationId: fresh.id,
      amountDueCents: fresh.amountDueCents,
      reason: "amount_changed",
    };
  }

  const sp = subscriptionPeriod(subscription);
  const periodStart = sp.start ? new Date(sp.start * 1000) : null;
  const periodEnd = sp.end ? new Date(sp.end * 1000) : null;
  const effectiveAt = new Date(quotation.prorationTimestamp * 1000);

  const intent = await buildAdjustmentIntent({
    userId,
    quotationId: quotation.id,
    fromPlan: quotation.fromPlan,
    toPlan: approved.planSlug,
    periodStart,
    periodEnd,
    effectiveAt,
    expectedAmountCents: preview.dueTodayCents,
    currency: approved.currency,
  });

  const operationId = buildAdjustmentOperationId({
    userId,
    subscriptionId: subscription.id,
    itemId: item?.id ?? "",
    fromPriceId: quotation.fromPriceId,
    toPriceId: approved.priceId,
    periodStart: sp.start,
    periodEnd: sp.end,
    prorationTimestamp: quotation.prorationTimestamp,
    amountCents: preview.dueTodayCents,
  });

  // 1. persist the INTENDED adjustment before touching Stripe
  const persisted = await persistAdjustmentIntent({
    operationId,
    userId,
    stripeCustomerId: customerId,
    subscriptionId: subscription.id,
    subscriptionItemId: item?.id ?? "",
    fromPlan: quotation.fromPlan,
    toPlan: approved.planSlug,
    fromPriceId: quotation.fromPriceId,
    toPriceId: approved.priceId,
    quotationId: quotation.id,
    intent,
    amountPreviewed: preview.dueTodayCents,
    currency: approved.currency,
  });

  if (persisted.alreadyApplied) {
    // Already paid and applied for this exact logical operation: never charge again.
    const [row] = await db
      .select()
      .from(subscriptionAdjustmentsTable)
      .where(eq(subscriptionAdjustmentsTable.operationId, operationId));
    return {
      kind: "applied",
      plan: approved.planSlug,
      previousPlan: quotation.fromPlan,
      dueTodayCents: row?.amountCharged ?? preview.dueTodayCents,
      amountChargedCents: row?.amountCharged ?? preview.dueTodayCents,
      invoiceId: row?.stripeInvoiceId ?? null,
      renewalDate: periodEnd ? periodEnd.toISOString() : null,
      nextRenewalCents: approved.unitAmount,
      allowances: intent.adjustedAllowances,
      remainingFraction: intent.remainingFraction,
      operationId,
      alreadyApplied: true,
    };
  }

  // 2. execute the Stripe change (idempotent by operation id)
  let updated: Stripe.Subscription;
  try {
    updated = await applySubscriptionUpgrade(stripe, subscription, approved.priceId, quotation.prorationTimestamp, operationId);
  } catch (err) {
    const e = err as { raw?: { message?: string }; message?: string };
    const message = e?.raw?.message ?? e?.message ?? "payment_failed";
    await db
      .update(subscriptionAdjustmentsTable)
      .set({
        status: "failed",
        reconciliationStatus: "failed",
        failureReason: message,
        nextAttemptAt: null,
        attempts: 1,
        lastAttemptAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(subscriptionAdjustmentsTable.operationId, operationId));
    logger.warn({ err, userId, operationId }, "Upgrade payment failed - previous paid plan retained");
    return { kind: "payment_failed", operationId, message, planUnchanged: quotation.fromPlan };
  }

  const invoice = (updated as unknown as { latest_invoice?: unknown }).latest_invoice ?? null;
  const invoiceObj = invoice && typeof invoice === "object" ? (invoice as { id?: string }) : null;
  const settled = invoiceIsSettled(invoice);
  const onTargetPrice = subscriptionNowOnPrice(updated, approved.priceId);

  const pendingUpdate = (updated as unknown as { pending_update?: unknown }).pending_update ?? null;

  if (!settled || !onTargetPrice || pendingUpdate) {
    const hosted = hostedInvoiceUrl(invoice);
    const secret = invoiceClientSecret(invoice);
    await db
      .update(subscriptionAdjustmentsTable)
      .set({
        status: pendingUpdate || invoiceNeedsAction(invoice) ? "payment_required" : "payment_required",
        reconciliationStatus: "pending",
        stripeInvoiceId: invoiceObj?.id ?? null,
        hostedInvoiceUrl: hosted,
        failureReason: pendingUpdate ? "pending_update" : "invoice_payment_pending",
        nextAttemptAt: new Date(Date.now() + 30_000),
        attempts: 1,
        lastAttemptAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(subscriptionAdjustmentsTable.operationId, operationId));

    return {
      kind: "pending",
      operationId,
      hostedInvoiceUrl: hosted,
      clientSecret: secret,
      invoiceId: invoiceObj?.id ?? null,
      planUnchanged: quotation.fromPlan,
      targetPlan: approved.planSlug,
    };
  }

  // 3. persist the confirmed payment, then 4. apply entitlements atomically
  await markAdjustmentPaymentConfirmed({
    operationId,
    invoiceId: invoiceObj?.id ?? null,
    paymentIntentId:
      typeof (invoice as { payment_intent?: unknown }).payment_intent === "string"
        ? ((invoice as { payment_intent?: string }).payment_intent as string)
        : ((invoice as { payment_intent?: { id?: string } }).payment_intent?.id ?? null),
    amountCharged: (invoice as { amount_paid?: number }).amount_paid ?? null,
  });

  try {
    const res = await applyAdjustmentEntitlements(operationId);
    return {
      kind: "applied",
      plan: approved.planSlug,
      previousPlan: quotation.fromPlan,
      dueTodayCents: preview.dueTodayCents,
      amountChargedCents: (invoice as { amount_paid?: number }).amount_paid ?? preview.dueTodayCents,
      invoiceId: invoiceObj?.id ?? null,
      renewalDate: periodEnd ? periodEnd.toISOString() : null,
      nextRenewalCents: approved.unitAmount,
      allowances: intent.adjustedAllowances,
      remainingFraction: intent.remainingFraction,
      operationId,
      alreadyApplied: res.alreadyApplied,
    };
  } catch (err) {
    // Payment succeeded but the entitlement transaction failed: the customer
    // keeps their existing access and the worker applies the stored intent.
    const wait = backoffMs(1);
    await db
      .update(subscriptionAdjustmentsTable)
      .set({
        status: "paid_unreconciled",
        reconciliationStatus: "pending",
        failureReason: "apply_failed",
        nextAttemptAt: new Date(Date.now() + wait),
        updatedAt: new Date(),
      })
      .where(eq(subscriptionAdjustmentsTable.operationId, operationId));
    logger.error({ err, userId, operationId }, "Paid upgrade awaiting automatic entitlement recovery");
    return {
      kind: "pending",
      operationId,
      hostedInvoiceUrl: null,
      clientSecret: null,
      invoiceId: invoiceObj?.id ?? null,
      planUnchanged: quotation.fromPlan,
      targetPlan: approved.planSlug,
    };
  }
}

/** Best-effort safety net used when generic sync runs for an account with an
 *  unresolved adjustment: never grant the FULL new monthly allowance. */
export async function unresolvedAdjustmentForUser(userId: string): Promise<
  { operationId: string; toPlan: string; status: string } | null
> {
  const [row] = await db
    .select({
      operationId: subscriptionAdjustmentsTable.operationId,
      toPlan: subscriptionAdjustmentsTable.toPlan,
      status: subscriptionAdjustmentsTable.status,
    })
    .from(subscriptionAdjustmentsTable)
    .where(
      and(
        eq(subscriptionAdjustmentsTable.userId, userId),
        isNull(subscriptionAdjustmentsTable.entitlementAppliedAt),
        sql`${subscriptionAdjustmentsTable.status} in ('executing','paid_unreconciled','payment_required','payment_confirmed')`,
      ),
    )
    .limit(1);
  return row ?? null;
}

export { applyOwnerPlanToProjects };
