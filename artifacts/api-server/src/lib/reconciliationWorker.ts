/**
 * Automatic subscription reconciliation worker.
 *
 * Recovers, using the ONE authoritative adjustment service:
 *  - paid upgrades awaiting entitlement application (paid_unreconciled),
 *  - payments that needed authentication and were later completed,
 *  - interrupted database writes (executing rows),
 *  - delayed or missed webhooks,
 *  - stale account subscription records (bounded consistency sweep),
 *  - scheduled downgrades that have reached their effective date.
 *
 * Safety properties: advisory-lock concurrency protection, bounded batch and
 * bounded retries with exponential backoff, never initiates a new charge,
 * never queries every Stripe customer (only unresolved operations, plus a small
 * bounded sweep of accounts whose paid period has just rolled over), and
 * structured logging for every attempt.
 */
import { and, asc, eq, isNull, lte, or, sql } from "drizzle-orm";
import { db, pool, subscriptionAdjustmentsTable, usersTable, adminNotificationsTable } from "@workspace/db";
import { logger } from "./logger.js";
import { getUncachableStripeClient } from "../stripeClient.js";
import { recoverAdjustment } from "./subscriptionUpgrade.js";
import { fulfilRenewal, listRecoverableRenewals } from "./renewalFulfillments.js";
import { getMonthlySecondsByPlan } from "./videoConfig.js";
import { reconcileAccountSubscription } from "./subscriptionActivation.js";

const ADVISORY_LOCK_KEY = 8821421; // arbitrary, stable namespace for this worker
const TICK_MS = Number(process.env.RECONCILIATION_INTERVAL_MS ?? 60_000);
const BATCH_SIZE = Number(process.env.RECONCILIATION_BATCH_SIZE ?? 20);
const SWEEP_LIMIT = Number(process.env.RECONCILIATION_SWEEP_LIMIT ?? 3);

let timer: NodeJS.Timeout | null = null;
let running = false;

/**
 * Session-level Postgres advisory locks belong to a CONNECTION, not to the
 * pool: acquiring and releasing on different pooled sessions would leak the
 * lock and make concurrency protection meaningless. We therefore check out ONE
 * dedicated client for the whole tick and always release + return it.
 */
let lockedClient: { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>; release: () => void } | null = null;

async function acquireWorkerLock(): Promise<boolean> {
  const client = await pool.connect();
  try {
    const res = await client.query("select pg_try_advisory_lock($1) as ok", [ADVISORY_LOCK_KEY]);
    const ok = res.rows?.[0]?.ok === true;
    if (!ok) {
      client.release();
      return false;
    }
    lockedClient = client as unknown as typeof lockedClient;
    return true;
  } catch (err) {
    client.release();
    throw err;
  }
}

async function releaseWorkerLock(): Promise<void> {
  const client = lockedClient;
  lockedClient = null;
  if (!client) return;
  try {
    await client.query("select pg_advisory_unlock($1)", [ADVISORY_LOCK_KEY]);
  } catch (err) {
    logger.warn({ err }, "Reconciliation worker: failed to release advisory lock explicitly (connection close releases it)");
  } finally {
    try { client.release(); } catch { /* already released */ }
  }
}

/** Retry exhaustion must be visible to the owner, not only in the log. */
async function raiseOwnerAlert(row: { operationId: string; userId: string; toPlan: string; amountCharged: number | null }) {
  try {
    await db.insert(adminNotificationsTable).values({
      type: "reconciliation_needs_attention",
      title: "Subscription payment needs manual reconciliation",
      body: `Paid plan change ${row.operationId} for account ${row.userId} (target plan: ${row.toPlan}${
        row.amountCharged != null ? `, charged ${(row.amountCharged / 100).toFixed(2)}` : ""
      }) exhausted automatic recovery after 12 attempts. The customer keeps their existing access; no new charge was made. Manual reconciliation is required.`,
      link: "/admin/reconciliation",
    });
  } catch (err) {
    logger.error({ err, operationId: row.operationId }, "Reconciliation worker: failed to raise owner alert");
  }
}

/** Re-attempt renewal fulfilments that rolled back (no new charge ever). */
async function processRecoverableRenewals(): Promise<{ renewals: number; renewalsFulfilled: number }> {
  const rows = await listRecoverableRenewals(10);
  let fulfilled = 0;
  for (const row of rows) {
    try {
      const alloc = await getMonthlySecondsByPlan(row.plan);
      const res = await fulfilRenewal({
        userId: row.userId,
        stripeSubscriptionId: row.stripeSubscriptionId,
        stripeInvoiceId: row.stripeInvoiceId,
        billingReason: row.billingReason,
        periodStart: new Date(row.periodStart),
        periodEnd: row.periodEnd ? new Date(row.periodEnd) : null,
        plan: row.plan,
        monthlySecondsAlloc: alloc,
        amountPaid: row.amountPaid ?? null,
      });
      if (res.fulfilled) {
        fulfilled += 1;
        logger.info({ invoiceId: row.stripeInvoiceId, userId: row.userId }, "Reconciliation worker: renewal fulfilment recovered");
      }
    } catch (err) {
      logger.error({ err, invoiceId: row.stripeInvoiceId }, "Reconciliation worker: renewal recovery failed");
    }
  }
  return { renewals: rows.length, renewalsFulfilled: fulfilled };
}

export interface ReconciliationTickSummary {
  processed: number;
  renewals: number;
  renewalsFulfilled: number;
  applied: number;
  pending: number;
  failed: number;
  swept: number;
  repaired: number;
}

async function processUnresolvedAdjustments(): Promise<{
  processed: number;
  applied: number;
  pending: number;
  failed: number;
}> {
  const stripe = getUncachableStripeClient();
  const now = new Date();
  const unresolved = await db
    .select()
    .from(subscriptionAdjustmentsTable)
    .where(
      and(
        isNull(subscriptionAdjustmentsTable.entitlementAppliedAt),
        or(
          lte(subscriptionAdjustmentsTable.nextAttemptAt, now),
          isNull(subscriptionAdjustmentsTable.nextAttemptAt),
        ),
        sql`${subscriptionAdjustmentsTable.status} in ('executing','paid_unreconciled','payment_required','payment_confirmed','scheduled')`,
      ),
    )
    .orderBy(asc(subscriptionAdjustmentsTable.createdAt))
    .limit(BATCH_SIZE);

  let applied = 0;
  let pending = 0;
  let failed = 0;

  for (const row of unresolved) {
    try {
      const outcome = await recoverAdjustment(row, stripe);
      if (outcome.outcome === "applied") {
        applied += 1;
        logger.info(
          { operationId: row.operationId, userId: row.userId, alreadyApplied: outcome.alreadyApplied },
          "Reconciliation worker: adjustment applied",
        );
      } else if (outcome.outcome === "still_pending") {
        pending += 1;
      } else {
        failed += 1;
        logger.warn({ operationId: row.operationId, outcome: outcome.outcome }, "Reconciliation worker: adjustment closed");
        if (outcome.outcome === "abandoned" && outcome.reason === "max_recovery_attempts") {
          await raiseOwnerAlert({
            operationId: row.operationId,
            userId: row.userId,
            toPlan: row.toPlan,
            amountCharged: row.amountCharged ?? null,
          });
        }
      }
    } catch (err) {
      failed += 1;
      logger.error({ err, operationId: row.operationId }, "Reconciliation worker: unexpected failure");
    }
  }

  return { processed: unresolved.length, applied, pending, failed };
}

/**
 * Bounded consistency sweep: accounts whose paid period has ended but whose
 * recorded plan/period may be stale. Never lists customers from Stripe.
 */
async function sweepStaleAccounts(): Promise<{ swept: number; repaired: number }> {
  const stripe = getUncachableStripeClient();
  const stale = await db
    .select({ id: usersTable.id })
    .from(usersTable)
    .where(
      and(
        sql`${usersTable.subscriptionStatus} in ('active','trialing')`,
        sql`${usersTable.stripeSubscriptionId} is not null`,
        sql`${usersTable.subscriptionPeriodEnd} is not null`,
        sql`${usersTable.subscriptionPeriodEnd} < now() - interval '1 hour'`,
      ),
    )
    .limit(SWEEP_LIMIT);

  let repaired = 0;
  for (const user of stale) {
    try {
      const res = await reconcileAccountSubscription(stripe, user.id);
      if (res && (res as { changed?: boolean }).changed) repaired += 1;
    } catch (err) {
      logger.warn({ err, userId: user.id }, "Reconciliation worker: consistency sweep failed for account");
    }
  }
  return { swept: stale.length, repaired };
}

export async function runReconciliationTick(): Promise<ReconciliationTickSummary | null> {
  if (running) return null;
  running = true;
  try {
    const gotLock = await acquireWorkerLock();
    if (!gotLock) {
      logger.debug("Reconciliation worker: another instance holds the lock - skipping tick");
      return null;
    }
    try {
      const adj = await processUnresolvedAdjustments();
      const renewals = await processRecoverableRenewals();
      const sweep = await sweepStaleAccounts();
      const summary: ReconciliationTickSummary = { ...adj, ...renewals, ...sweep };
      if (summary.processed > 0 || summary.swept > 0 || summary.renewals > 0) {
        logger.info(summary, "Reconciliation worker tick");
      }
      return summary;
    } finally {
      await releaseWorkerLock();
    }
  } catch (err) {
    logger.error({ err }, "Reconciliation worker tick failed");
    return null;
  } finally {
    running = false;
  }
}

/** Start the periodic worker. Safe to call once at boot (idempotent). */
export function startReconciliationWorker(): void {
  if (timer) return;
  if (String(process.env.RECONCILIATION_WORKER ?? "on") === "off") {
    logger.info("Reconciliation worker disabled by configuration");
    return;
  }
  logger.info({ tickMs: TICK_MS, batchSize: BATCH_SIZE, sweepLimit: SWEEP_LIMIT }, "Reconciliation worker started");
  // Run soon after boot so an interrupted deploy recovers quickly.
  setTimeout(() => { void runReconciliationTick(); }, 8_000);
  timer = setInterval(() => { void runReconciliationTick(); }, TICK_MS);
  if (typeof timer.unref === "function") timer.unref();
}

export function stopReconciliationWorker(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

/** Unresolved operations, for the owner-facing status endpoint. */
export async function listUnresolvedAdjustments(limit = 50) {
  return db
    .select({
      operationId: subscriptionAdjustmentsTable.operationId,
      userId: subscriptionAdjustmentsTable.userId,
      status: subscriptionAdjustmentsTable.status,
      reconciliationStatus: subscriptionAdjustmentsTable.reconciliationStatus,
      failureReason: subscriptionAdjustmentsTable.failureReason,
      attempts: subscriptionAdjustmentsTable.attempts,
      nextAttemptAt: subscriptionAdjustmentsTable.nextAttemptAt,
      fromPlan: subscriptionAdjustmentsTable.fromPlan,
      toPlan: subscriptionAdjustmentsTable.toPlan,
      amountPreviewed: subscriptionAdjustmentsTable.amountPreviewed,
      amountCharged: subscriptionAdjustmentsTable.amountCharged,
      createdAt: subscriptionAdjustmentsTable.createdAt,
    })
    .from(subscriptionAdjustmentsTable)
    .where(isNull(subscriptionAdjustmentsTable.entitlementAppliedAt))
    .orderBy(asc(subscriptionAdjustmentsTable.createdAt))
    .limit(limit);
}
