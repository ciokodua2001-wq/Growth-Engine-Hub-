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
import { db, subscriptionAdjustmentsTable, usersTable } from "@workspace/db";
import { logger } from "./logger.js";
import { getUncachableStripeClient } from "../stripeClient.js";
import { recoverAdjustment } from "./subscriptionUpgrade.js";
import { reconcileAccountSubscription } from "./subscriptionActivation.js";

const ADVISORY_LOCK_KEY = 8821421; // arbitrary, stable namespace for this worker
const TICK_MS = Number(process.env.RECONCILIATION_INTERVAL_MS ?? 60_000);
const BATCH_SIZE = Number(process.env.RECONCILIATION_BATCH_SIZE ?? 20);
const SWEEP_LIMIT = Number(process.env.RECONCILIATION_SWEEP_LIMIT ?? 3);

let timer: NodeJS.Timeout | null = null;
let running = false;

/** Postgres advisory lock: only one worker instance processes a tick. */
async function acquireWorkerLock(): Promise<boolean> {
  const res = await db.execute(sql`select pg_try_advisory_lock(${ADVISORY_LOCK_KEY}) as ok`);
  const rows = (res as unknown as { rows?: Array<{ ok: boolean }> }).rows ?? [];
  return rows[0]?.ok === true;
}

async function releaseWorkerLock(): Promise<void> {
  await db.execute(sql`select pg_advisory_unlock(${ADVISORY_LOCK_KEY})`);
}

export interface ReconciliationTickSummary {
  processed: number;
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
      const sweep = await sweepStaleAccounts();
      const summary: ReconciliationTickSummary = { ...adj, ...sweep };
      if (summary.processed > 0 || summary.swept > 0) {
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
