/**
 * Durable renewal-fulfillment markers.
 *
 * Stripe's reported subscription period and the customer's financially
 * fulfilled entitlement period are DIFFERENT facts. A subscription timestamp
 * (customer.subscription.updated arriving before invoice.paid, or a sweep that
 * notices a newer period) must never establish that monthly capacity was
 * granted. Only a settled RENEWAL invoice claims a marker, and the unique key
 * (subscription, period_start) guarantees exactly one replenishment regardless
 * of webhook ordering or duplicate delivery.
 */
import { and, desc, eq, lt, sql } from "drizzle-orm";
import {
  db,
  projectsTable,
  subscriptionPeriodEntitlementsTable,
  subscriptionRenewalFulfillmentsTable,
  usersTable,
  videoWalletsTable,
  videoSecondLogsTable,
} from "@workspace/db";
import { logger } from "./logger.js";

export async function claimRenewalFulfillment(params: {
  userId: string;
  stripeSubscriptionId: string;
  stripeInvoiceId: string;
  billingReason: string | null;
  periodStart: Date;
  periodEnd: Date | null;
  plan: string;
  amountPaid: number | null;
}): Promise<{ claimed: boolean }> {
  const inserted = await db
    .insert(subscriptionRenewalFulfillmentsTable)
    .values({
      userId: params.userId,
      stripeSubscriptionId: params.stripeSubscriptionId,
      stripeInvoiceId: params.stripeInvoiceId,
      billingReason: params.billingReason,
      periodStart: params.periodStart,
      periodEnd: params.periodEnd,
      plan: params.plan,
      amountPaid: params.amountPaid,
    })
    .onConflictDoNothing({
      target: [subscriptionRenewalFulfillmentsTable.stripeSubscriptionId, subscriptionRenewalFulfillmentsTable.periodStart],
    })
    .returning({ id: subscriptionRenewalFulfillmentsTable.id });
  return { claimed: inserted.length > 0 };
}

/** True only when THIS period has a financially fulfilled renewal marker. */
export async function hasRenewalFulfillment(
  stripeSubscriptionId: string,
  periodStart: Date,
): Promise<boolean> {
  const rows = await db
    .select({ id: subscriptionRenewalFulfillmentsTable.id })
    .from(subscriptionRenewalFulfillmentsTable)
    .where(
      and(
        eq(subscriptionRenewalFulfillmentsTable.stripeSubscriptionId, stripeSubscriptionId),
        eq(subscriptionRenewalFulfillmentsTable.periodStart, periodStart),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/**
 * Only a genuine recurring renewal may replenish a full monthly allowance.
 * A mid-cycle upgrade invoice (`subscription_update`) carries prorations and
 * must never be mistaken for a renewal.
 */
export function isFullRenewalBillingReason(reason: string | null | undefined): boolean {
  return reason === "subscription_cycle";
}


/**
 * The financially fulfilled entitlement period for an account.
 *
 * Stripe's reported subscription period (users.subscription_period_start) may
 * be advanced by customer.subscription.updated BEFORE the renewal invoice is
 * paid. Consumption-period resolution must therefore use the durable fulfilled
 * marker, falling back to the recorded subscription period only when no
 * fulfillment record exists yet (first activation / trial).
 */
/** Does a durable renewal obligation exist for this subscription+period? */
export async function renewalIntentExists(stripeSubscriptionId: string, periodStart: Date): Promise<boolean> {
  const rows = await db
    .select({ id: subscriptionRenewalFulfillmentsTable.id })
    .from(subscriptionRenewalFulfillmentsTable)
    .where(
      and(
        eq(subscriptionRenewalFulfillmentsTable.stripeSubscriptionId, stripeSubscriptionId),
        eq(subscriptionRenewalFulfillmentsTable.periodStart, periodStart),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

export async function resolveFulfilledPeriodStart(userId: string): Promise<Date> {
  // Scope to the CURRENT subscription identity: an older subscription's
  // fulfilled marker must never supply this subscriber's period (cancelled
  // customers who later buy a new subscription start a fresh history).
  const [current] = await db
    .select({ sub: usersTable.stripeSubscriptionId })
    .from(usersTable)
    .where(eq(usersTable.id, userId));
  const currentSub = current?.sub ?? null;
  const [marker] = await db
    .select({ periodStart: subscriptionRenewalFulfillmentsTable.periodStart })
    .from(subscriptionRenewalFulfillmentsTable)
    .where(
      and(
        eq(subscriptionRenewalFulfillmentsTable.userId, userId),
        eq(subscriptionRenewalFulfillmentsTable.status, "fulfilled"),
        currentSub ? eq(subscriptionRenewalFulfillmentsTable.stripeSubscriptionId, currentSub) : sql`true`,
      ),
    )
    .orderBy(desc(subscriptionRenewalFulfillmentsTable.periodStart))
    .limit(1);
  if (marker?.periodStart) return new Date(marker.periodStart);

  // No fulfilled renewal yet: the first paid period is the one recorded on the
  // wallet when entitlement was actually applied. Stripe's reported period is
  // NOT authoritative - it can advance before payment settles.
  const [walletFallback] = await db
    .select({ p: videoWalletsTable.billingPeriodStart })
    .from(videoWalletsTable)
    .where(eq(videoWalletsTable.userId, userId));
  if (walletFallback?.p) return new Date(walletFallback.p);

  const [u] = await db
    .select({ p: usersTable.subscriptionPeriodStart })
    .from(usersTable)
    .where(eq(usersTable.id, userId));
  if (u?.p) return new Date(u.p);

  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

export interface FulfilRenewalResult {
  fulfilled: boolean;
  alreadyFulfilled?: boolean;
  error?: string;
}

/**
 * Fulfil a settled renewal ATOMICALLY.
 *
 * The marker, the account's fulfilled plan/period, the allowance replenishment,
 * the wallet and the stale-override cleanup all commit in ONE transaction, and
 * the marker only becomes `fulfilled` inside it. A claimed marker therefore
 * never means "fulfilled". On failure everything rolls back and the row is left
 * `recovery_required` for the worker - the customer is never asked to pay again.
 */
export async function fulfilRenewal(params: {
  userId: string;
  stripeSubscriptionId: string;
  stripeInvoiceId: string;
  billingReason: string | null;
  periodStart: Date;
  periodEnd: Date | null;
  plan: string;
  monthlySecondsAlloc: number;
  amountPaid: number | null;
}): Promise<FulfilRenewalResult> {
  // PHASE 1 — persist the verified obligation DURABLY, in its own statement,
  // BEFORE any entitlement write. A rollback of the entitlement transaction can
  // therefore never destroy the only recovery record.
  let markerId: number | undefined;
  try {
    const inserted = await db
      .insert(subscriptionRenewalFulfillmentsTable)
      .values({
        userId: params.userId,
        stripeSubscriptionId: params.stripeSubscriptionId,
        stripeInvoiceId: params.stripeInvoiceId,
        billingReason: params.billingReason,
        periodStart: params.periodStart,
        periodEnd: params.periodEnd,
        plan: params.plan,
        amountPaid: params.amountPaid,
        status: "pending",
        intentPersistedAt: new Date(),
      })
      .onConflictDoNothing({
        target: [subscriptionRenewalFulfillmentsTable.stripeSubscriptionId, subscriptionRenewalFulfillmentsTable.periodStart],
      })
      .returning({ id: subscriptionRenewalFulfillmentsTable.id });
    markerId = inserted[0]?.id;

    if (!markerId) {
      const [existing] = await db
        .select()
        .from(subscriptionRenewalFulfillmentsTable)
        .where(
          and(
            eq(subscriptionRenewalFulfillmentsTable.stripeSubscriptionId, params.stripeSubscriptionId),
            eq(subscriptionRenewalFulfillmentsTable.periodStart, params.periodStart),
          ),
        );
      if (existing?.status === "fulfilled") return { fulfilled: true, alreadyFulfilled: true };
      markerId = existing?.id;
      if (!markerId) throw new Error("renewal_marker_unreadable_after_conflict");
      // Claim for processing WITHOUT ever regressing a fulfilled marker.
      await db
        .update(subscriptionRenewalFulfillmentsTable)
        .set({
          status: "processing",
          attempts: sql`${subscriptionRenewalFulfillmentsTable.attempts} + 1`,
          updatedAt: new Date(),
          intentPersistedAt: sql`coalesce(${subscriptionRenewalFulfillmentsTable.intentPersistedAt}, now())`,
        })
        .where(
          and(
            eq(subscriptionRenewalFulfillmentsTable.id, markerId),
            sql`${subscriptionRenewalFulfillmentsTable.status} <> 'fulfilled'`,
          ),
        );
    }
  } catch (err) {
    logger.error(
      { err, userId: params.userId, invoiceId: params.stripeInvoiceId },
      "Renewal intent could not be persisted - Stripe will redeliver invoice.paid and the worker will retry",
    );
    return { fulfilled: false, error: (err as Error)?.message ?? "intent_persist_failed" };
  }

  // PHASE 2 — entitlement writes in ONE transaction; the marker is marked
  // fulfilled only inside it, so "claimed" never means "fulfilled".
  try {
    await db.transaction(async (tx) => {
      await tx
        .update(subscriptionRenewalFulfillmentsTable)
        .set({ status: "processing", updatedAt: new Date() })
        .where(
          and(
            eq(subscriptionRenewalFulfillmentsTable.id, markerId!),
            sql`${subscriptionRenewalFulfillmentsTable.status} <> 'fulfilled'`,
          ),
        );

      await tx
        .update(usersTable)
        .set({
          plan: params.plan,
          subscriptionStatus: "active",
          subscriptionPeriodStart: params.periodStart,
          ...(params.periodEnd ? { subscriptionPeriodEnd: params.periodEnd } : {}),
          updatedAt: new Date(),
        })
        .where(eq(usersTable.id, params.userId));

      await tx
        .delete(subscriptionPeriodEntitlementsTable)
        .where(
          and(
            eq(subscriptionPeriodEntitlementsTable.userId, params.userId),
            lt(subscriptionPeriodEntitlementsTable.periodStart, params.periodStart),
          ),
        );

      const [wallet] = await tx
        .select()
        .from(videoWalletsTable)
        .where(eq(videoWalletsTable.userId, params.userId))
        .for("update");
      const alreadyThisPeriod =
        wallet?.billingPeriodStart && new Date(wallet.billingPeriodStart).getTime() === params.periodStart.getTime();
      if (wallet && !alreadyThisPeriod) {
        await tx
          .update(videoWalletsTable)
          .set({
            plan: params.plan,
            monthlyVideoSeconds: params.monthlySecondsAlloc,
            monthlySecondsUsed: 0,
            billingPeriodStart: params.periodStart,
            lastResetAt: new Date(),
          })
          .where(eq(videoWalletsTable.userId, params.userId));
        await tx.insert(videoSecondLogsTable).values({
          userId: params.userId,
          type: "monthly_reset",
          secondsChanged: params.monthlySecondsAlloc,
          fromMonthly: 0,
          fromPurchased: 0,
          newMonthlyBalance: params.monthlySecondsAlloc,
          newPurchasedBalance: wallet.purchasedVideoSeconds ?? 0,
          description: `Renewal fulfilled (${params.plan} plan) - invoice ${params.stripeInvoiceId}`,
        });
      } else if (!wallet) {
        await tx
          .insert(videoWalletsTable)
          .values({
            userId: params.userId,
            plan: params.plan,
            monthlyVideoSeconds: params.monthlySecondsAlloc,
            monthlySecondsUsed: 0,
            purchasedVideoSeconds: 0,
            totalPurchasedSeconds: 0,
            totalRenderedSeconds: 0,
            billingPeriodStart: params.periodStart,
            lastResetAt: new Date(),
          })
          .onConflictDoNothing({ target: videoWalletsTable.userId });
      }

      await tx
        .update(projectsTable)
        .set({ plan: params.plan })
        .where(eq(projectsTable.ownerId, params.userId));

      await tx
        .update(subscriptionRenewalFulfillmentsTable)
        .set({ status: "fulfilled", lastError: null, updatedAt: new Date() })
        .where(eq(subscriptionRenewalFulfillmentsTable.id, markerId!));
    });
    logger.info({ userId: params.userId, invoiceId: params.stripeInvoiceId }, "Renewal fulfilled atomically");
    return { fulfilled: true };
  } catch (err) {
    const message = (err as Error)?.message ?? "unknown_error";
    logger.error({ err, userId: params.userId, invoiceId: params.stripeInvoiceId }, "Renewal entitlement writes failed - obligation retained for recovery");
    // PHASE 3 — the marker still exists (phase 1 committed it); mark it
    // recoverable. A failure here is logged loudly, never swallowed.
    try {
      await db
        .update(subscriptionRenewalFulfillmentsTable)
        .set({
          status: "recovery_required",
          attempts: sql`${subscriptionRenewalFulfillmentsTable.attempts} + 1`,
          lastError: message,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(subscriptionRenewalFulfillmentsTable.id, markerId!),
            sql`${subscriptionRenewalFulfillmentsTable.status} <> 'fulfilled'`,
          ),
        );
    } catch (persistErr) {
      logger.error(
        { err: persistErr, markerId, invoiceId: params.stripeInvoiceId },
        "CRITICAL: recovery state could not be persisted for a paid renewal - marker remains pending/processing and will be picked up by the worker",
      );
    }
    return { fulfilled: false, error: message };
  }
}

/** Renewals a worker must re-attempt (never requires a new payment). */
export async function listRecoverableRenewals(limit = 10) {
  return db
    .select()
    .from(subscriptionRenewalFulfillmentsTable)
    .where(
      sql`${subscriptionRenewalFulfillmentsTable.status} in ('pending','processing','recovery_required')`,
    )
    .orderBy(subscriptionRenewalFulfillmentsTable.updatedAt)
    .limit(limit);
}
