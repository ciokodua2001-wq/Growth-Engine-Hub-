import { db } from "@workspace/db";
import { videoWalletsTable, videoSecondLogsTable } from "@workspace/db";
import { eq, sql, and } from "drizzle-orm";
import { getMonthlySecondsByPlan } from "./videoConfig.js";
import pino from "pino";

const logger = pino({ name: "videoWallet" });

export type VideoWalletBalance = {
  monthlySecondsTotal: number;
  monthlySecondsUsed: number;
  monthlySecondsRemaining: number;
  purchasedSecondsRemaining: number;
  purchasedBlueprints: number;
  totalPurchasedBlueprints: number;
  totalRemaining: number;
  plan: string;
  billingPeriodStart: Date | null;
  totalPurchasedSeconds: number;
  totalRenderedSeconds: number;
  lastResetAt: Date;
};

/**
 * Commercial video-capacity consumption rule (mirrored by the blueprint route):
 * 1. Included monthly `video_blueprints` allowance is consumed FIRST.
 * 2. When that count is exhausted, generation falls back to the video-seconds
 *    wallet (monthly remainder then purchased balance) at 15s per video.
 * This is pure/deterministic so it can be tested in isolation.
 */
export function planVideoCapacity(
  remainingBlueprints: number,
  totalRemainingSeconds: number,
  requestedCount: number,
): { usingPurchasedCapacity: boolean; allowedCount: number; allowed: boolean } {
  if (remainingBlueprints > 0) {
    const allowedCount = Math.max(1, Math.min(requestedCount, Math.max(0, Math.floor(remainingBlueprints))));
    return { usingPurchasedCapacity: false, allowedCount, allowed: true };
  }
  const maxBySeconds = Math.floor(totalRemainingSeconds / 15);
  if (maxBySeconds < 1) return { usingPurchasedCapacity: true, allowedCount: 0, allowed: false };
  return { usingPurchasedCapacity: true, allowedCount: Math.min(requestedCount, maxBySeconds), allowed: true };
}

// ── Helpers ────────────────────────────────────────────────────────────────────

export function needsMonthlyReset(lastResetAt: Date, now: Date = new Date()): boolean {
  const last = new Date(lastResetAt);
  return (
    now.getFullYear() > last.getFullYear() ||
    (now.getFullYear() === last.getFullYear() && now.getMonth() > last.getMonth())
  );
}

/** Authoritative billing-period reset decision (Stripe current_period_start). */
export function shouldResetForPeriod(previous: Date | null, next: Date): boolean {
  if (!previous) return true; // first known billing period
  return next.getTime() > previous.getTime();
}

function toBalance(row: typeof videoWalletsTable.$inferSelect): VideoWalletBalance {
  const monthlyRemaining = Math.max(0, row.monthlyVideoSeconds - row.monthlySecondsUsed);
  return {
    monthlySecondsTotal:      row.monthlyVideoSeconds,
    monthlySecondsUsed:       row.monthlySecondsUsed,
    monthlySecondsRemaining:  monthlyRemaining,
    purchasedSecondsRemaining: row.purchasedVideoSeconds,
    purchasedBlueprints:      row.purchasedBlueprints,
    totalPurchasedBlueprints: row.totalPurchasedBlueprints,
    totalRemaining:           monthlyRemaining + row.purchasedVideoSeconds,
    plan:                     row.plan,
    billingPeriodStart:       row.billingPeriodStart,
    totalPurchasedSeconds:    row.totalPurchasedSeconds,
    totalRenderedSeconds:     row.totalRenderedSeconds,
    lastResetAt:              row.lastResetAt,
  };
}

// ── Public API ─────────────────────────────────────────────────────────────────

/**
 * THE authoritative effective monthly video allowance.
 *
 * A wallet must never be synchronised against the full configured monthly
 * allowance while a financially fulfilled billing period carries a prorated
 * entitlement override (e.g. 435s of Growth at the midpoint). Every wallet
 * read/creation/sync therefore resolves through here.
 */
export async function resolveEffectiveMonthlySeconds(
  userId: string,
  plan: string,
  periodStart?: Date | null,
): Promise<{ seconds: number; fromOverride: boolean; periodStart: Date }> {
  const { getPeriodEntitlement } = await import("./periodEntitlements.js");
  const { resolveFulfilledPeriodStart } = await import("./renewalFulfillments.js");
  const period = periodStart ?? (await resolveFulfilledPeriodStart(userId));
  const override = await getPeriodEntitlement(userId, period);
  const entry = override?.allowances?.["video_seconds"];
  if (entry) {
    if (entry.adjusted === null) return { seconds: 0, fromOverride: true, periodStart: period };
    if (typeof entry.adjusted === "number") {
      return { seconds: Math.max(0, Math.floor(entry.adjusted)), fromOverride: true, periodStart: period };
    }
  }
  const configured = await getMonthlySecondsByPlan(plan);
  return { seconds: configured, fromOverride: false, periodStart: period };
}

export async function getOrCreateWallet(userId: string, plan?: string): Promise<VideoWalletBalance> {
  const [existing] = await db
    .select()
    .from(videoWalletsTable)
    .where(eq(videoWalletsTable.userId, userId));

  // A pack is one-time capacity: it must never overwrite the wallet's plan
  // from stale Checkout metadata (e.g. an upgrade that landed after purchase).
  const resolvedPlan = existing?.plan ?? plan ?? "trial";
  // Effective allowance honours any prorated in-period override.
  const effective = await resolveEffectiveMonthlySeconds(userId, resolvedPlan, existing?.billingPeriodStart ?? null);
  const monthlyAlloc = effective.seconds;

  if (!existing) {
    // Concurrency-safe initialisation: two simultaneous purchase deliveries can
    // both observe a missing wallet. Insert-or-nothing on the unique user_id
    // index, then re-read authoritatively; only the winning insert writes the
    // single initial allocation log.
    const inserted = await db
      .insert(videoWalletsTable)
      .values({
        userId,
        plan: resolvedPlan,
        monthlyVideoSeconds:   monthlyAlloc,
        monthlySecondsUsed:    0,
        purchasedVideoSeconds: 0,
        totalPurchasedSeconds: 0,
        totalRenderedSeconds:  0,
        billingPeriodStart:    effective.periodStart,
        lastResetAt:           new Date(),
      })
      .onConflictDoNothing({ target: videoWalletsTable.userId })
      .returning();

    if (inserted[0]) {
      if (monthlyAlloc > 0) {
        await db.insert(videoSecondLogsTable).values({
          userId,
          type:               "monthly_reset",
          secondsChanged:     monthlyAlloc,
          fromMonthly:        0,
          fromPurchased:      0,
          newMonthlyBalance:  monthlyAlloc,
          newPurchasedBalance: 0,
          description:        `Initial monthly allocation (${resolvedPlan} plan)`,
        });
      }
      return toBalance(inserted[0]);
    }

    const [raced] = await db
      .select()
      .from(videoWalletsTable)
      .where(eq(videoWalletsTable.userId, userId));
    if (raced) return toBalance(raced);
    throw new Error(`Wallet initialisation failed for user ${userId}: row neither inserted nor readable`);
  }

  // NEVER auto-replenish on calendar month. A paid wallet is reset ONLY by
  // resetMonthlySecondsForUser, driven by the authoritative Stripe billing
  // period. Here we only sync plan/allotment changes without touching usage.

  // Sync plan change or allotment config change without resetting usage
  // A valid prorated allowance for the SAME period is authoritative: never
  // replace it with the full monthly configuration.
  const sameProratedPeriod =
    effective.fromOverride &&
    existing.billingPeriodStart &&
    new Date(existing.billingPeriodStart).getTime() === effective.periodStart.getTime();

  if ((plan && plan !== existing.plan) || (!sameProratedPeriod && existing.monthlyVideoSeconds !== monthlyAlloc)) {
    const [updated] = await db
      .update(videoWalletsTable)
      .set({ plan: resolvedPlan, monthlyVideoSeconds: monthlyAlloc, updatedAt: new Date() })
      .where(eq(videoWalletsTable.userId, userId))
      .returning();
    return toBalance(updated!);
  }

  return toBalance(existing);
}

export async function checkVideoSeconds(
  userId: string,
  plan: string,
  requiredSeconds: number,
): Promise<{ allowed: boolean; balance: VideoWalletBalance; message?: string }> {
  const balance = await getOrCreateWallet(userId, plan);

  if (balance.totalRemaining < requiredSeconds) {
    const have = balance.totalRemaining;
    const msg =
      have === 0
        ? `Your monthly video allowance is used up. Purchase additional video seconds or wait for your next billing cycle.`
        : `This video needs ${requiredSeconds}s but you only have ${have}s remaining. Purchase additional video seconds to continue.`;
    return { allowed: false, balance, message: msg };
  }

  return { allowed: true, balance };
}

/** Atomically consume the wallet allowance before a billable generation starts. */
export async function reserveVideoSeconds(
  userId: string,
  seconds: number,
  videoId: number,
  projectId: number,
  description: string,
  plan?: string,
): Promise<boolean> {
  await getOrCreateWallet(userId, plan);
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(videoWalletsTable)
      .where(eq(videoWalletsTable.userId, userId)).for("update");
    if (!row) return false;
    const [prior] = await tx.select({ id: videoSecondLogsTable.id }).from(videoSecondLogsTable).where(and(
      eq(videoSecondLogsTable.userId, userId), eq(videoSecondLogsTable.videoId, videoId), eq(videoSecondLogsTable.type, "deduction"),
    ));
    if (prior) return true;
    const monthly = Math.max(0, row.monthlyVideoSeconds - row.monthlySecondsUsed);
    if (monthly + row.purchasedVideoSeconds < seconds) return false;
    const fromMonthly = Math.min(seconds, monthly);
    const fromPurchased = seconds - fromMonthly;
    await tx.update(videoWalletsTable).set({
      monthlySecondsUsed: row.monthlySecondsUsed + fromMonthly,
      purchasedVideoSeconds: row.purchasedVideoSeconds - fromPurchased,
      totalRenderedSeconds: row.totalRenderedSeconds + seconds,
      updatedAt: new Date(),
    }).where(eq(videoWalletsTable.userId, userId));
    await tx.insert(videoSecondLogsTable).values({
      userId, videoId, projectId, type: "deduction", secondsChanged: -seconds,
      fromMonthly, fromPurchased,
      newMonthlyBalance: monthly - fromMonthly,
      newPurchasedBalance: row.purchasedVideoSeconds - fromPurchased,
      description,
    });
    return true;
  });
}

/** Refund the unspent portion of a render reservation once, safely under retries. */
export async function refundReservedVideoSeconds(
  userId: string,
  refundTarget: number,
  videoId: number,
  projectId: number,
  description: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    const [wallet] = await tx.select().from(videoWalletsTable)
      .where(eq(videoWalletsTable.userId, userId)).for("update");
    if (!wallet) return;
    const [deduction] = await tx.select().from(videoSecondLogsTable).where(and(
      eq(videoSecondLogsTable.userId, userId), eq(videoSecondLogsTable.videoId, videoId), eq(videoSecondLogsTable.type, "deduction"),
    ));
    if (!deduction) return;
    const refunds = await tx.select().from(videoSecondLogsTable).where(and(
      eq(videoSecondLogsTable.userId, userId), eq(videoSecondLogsTable.videoId, videoId), eq(videoSecondLogsTable.type, "refund"),
    ));
    const alreadyRefunded = refunds.reduce((sum, row) => sum + row.secondsChanged, 0);
    const target = Math.min(Math.max(0, refundTarget), -deduction.secondsChanged);
    const delta = target - alreadyRefunded;
    if (delta <= 0) return;
    const alreadyMonthly = refunds.reduce((sum, row) => sum + row.fromMonthly, 0);
    const alreadyPurchased = refunds.reduce((sum, row) => sum + row.fromPurchased, 0);
    let monthlyDelta = Math.min(Math.max(0, target - deduction.fromPurchased), deduction.fromMonthly) - alreadyMonthly;
    let purchasedDelta = Math.min(target, deduction.fromPurchased) - alreadyPurchased;
    if (wallet.lastResetAt > deduction.createdAt) {
      purchasedDelta += monthlyDelta;
      monthlyDelta = 0;
    }
    await tx.update(videoWalletsTable).set({
      monthlySecondsUsed: Math.max(0, wallet.monthlySecondsUsed - monthlyDelta),
      purchasedVideoSeconds: wallet.purchasedVideoSeconds + purchasedDelta,
      totalRenderedSeconds: Math.max(0, wallet.totalRenderedSeconds - delta),
      updatedAt: new Date(),
    }).where(eq(videoWalletsTable.userId, userId));
    await tx.insert(videoSecondLogsTable).values({
      userId, videoId, projectId, type: "refund", secondsChanged: delta,
      fromMonthly: monthlyDelta, fromPurchased: purchasedDelta,
      newMonthlyBalance: Math.max(0, wallet.monthlyVideoSeconds - wallet.monthlySecondsUsed + monthlyDelta),
      newPurchasedBalance: wallet.purchasedVideoSeconds + purchasedDelta,
      description,
    });
  });
}

export async function deductVideoSeconds(
  userId: string,
  seconds: number,
  videoId: number,
  projectId: number,
  description: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    // Lock the wallet row and check the render-specific ledger entry inside
    // the same transaction. Retries/recovery for one video cannot deduct twice.
    const [row] = await tx
      .select()
      .from(videoWalletsTable)
      .where(eq(videoWalletsTable.userId, userId))
      .for("update");

    if (!row) {
      logger.warn({ userId, videoId }, "No wallet found for deduction - skipping");
      return;
    }

    const [priorDeduction] = await tx.select({ id: videoSecondLogsTable.id })
      .from(videoSecondLogsTable)
      .where(and(
        eq(videoSecondLogsTable.userId, userId),
        eq(videoSecondLogsTable.videoId, videoId),
        eq(videoSecondLogsTable.type, "deduction"),
      ));
    if (priorDeduction) {
      logger.info({ userId, videoId }, "Duplicate render deduction ignored");
      return;
    }

    const monthlyAvail  = Math.max(0, row.monthlyVideoSeconds - row.monthlySecondsUsed);
    const fromMonthly   = Math.min(seconds, monthlyAvail);
    const fromPurchased = Math.max(0, seconds - fromMonthly);

    const newMonthlyUsed  = row.monthlySecondsUsed + fromMonthly;
    const newPurchased    = Math.max(0, row.purchasedVideoSeconds - fromPurchased);
    const newMonthlyBalance = Math.max(0, row.monthlyVideoSeconds - newMonthlyUsed);

    await tx
      .update(videoWalletsTable)
      .set({
        monthlySecondsUsed:    newMonthlyUsed,
        purchasedVideoSeconds: newPurchased,
        totalRenderedSeconds:  row.totalRenderedSeconds + seconds,
        updatedAt:             new Date(),
      })
      .where(eq(videoWalletsTable.userId, userId));

    await tx.insert(videoSecondLogsTable).values({
      userId,
      videoId,
      projectId,
      type:               "deduction",
      secondsChanged:     -seconds,
      fromMonthly,
      fromPurchased,
      newMonthlyBalance,
      newPurchasedBalance: newPurchased,
      description,
    });
  });

  logger.info({ userId, videoId, seconds }, "Video seconds deducted from wallet");
}

export async function creditPurchasedSeconds(
  userId: string,
  seconds: number,
  stripeSessionId: string,
  amountPaidUsd: number,
  plan?: string,
  blueprints = 0,
): Promise<VideoWalletBalance> {
  await getOrCreateWallet(userId, plan);

  const result = await db.transaction(async (tx) => {
    // Idempotency record first: the unique index on stripe_session_id serializes
    // concurrent deliveries and rejects duplicates atomically.
    const inserted = await tx
      .insert(videoSecondLogsTable)
      .values({
        userId,
        type:                "purchased_credit",
        secondsChanged:      0,
        fromMonthly:         0,
        fromPurchased:       0,
        newMonthlyBalance:   0,
        newPurchasedBalance: 0,
        description:         "purchasing video credit",
        stripeSessionId,
        amountPaidUsd,
      })
      .onConflictDoNothing()
      .returning({ id: videoSecondLogsTable.id });

    // Already processed (duplicate or concurrent delivery) - no additional credit.
    if (inserted.length === 0) return { duplicate: true as const };

    const [updated] = await tx
      .update(videoWalletsTable)
      .set({
        purchasedVideoSeconds:   sql`purchased_video_seconds + ${seconds}`,
        totalPurchasedSeconds:   sql`total_purchased_seconds + ${seconds}`,
        purchasedBlueprints:     sql`purchased_blueprints + ${blueprints}`,
        totalPurchasedBlueprints: sql`total_purchased_blueprints + ${blueprints}`,
        updatedAt: new Date(),
      })
      .where(eq(videoWalletsTable.userId, userId))
      .returning();

    if (!updated) throw new Error(`Wallet not found for user ${userId}`);

    const newMonthlyBalance = Math.max(0, updated.monthlyVideoSeconds - updated.monthlySecondsUsed);

    await tx
      .update(videoSecondLogsTable)
      .set({
        secondsChanged:      seconds,
        blueprintChanged:    blueprints,
        newMonthlyBalance,
        newPurchasedBalance: updated.purchasedVideoSeconds,
        newBlueprintBalance: updated.purchasedBlueprints,
        description:         `Purchased ${seconds}s video credit + ${blueprints} blueprints`,
      })
      .where(eq(videoSecondLogsTable.id, inserted[0].id));

    return { duplicate: false as const, balance: toBalance(updated) };
  });

  if (result.duplicate) {
    logger.info({ userId, stripeSessionId }, "Duplicate video-credit checkout ignored (already processed)");
    return getOrCreateWallet(userId, plan);
  }

  logger.info({ userId, seconds, stripeSessionId }, "Purchased video seconds credited");
  return result.balance;
}

/**
 * Atomically consume purchased blueprint capacity. Row lock + balance check
 * prevent two concurrent generations spending the final blueprint; a unique
 * operationKey makes retries of the same operation idempotent.
 */
export async function deductPurchasedBlueprints(
  userId: string,
  count: number,
  projectId: number | null,
  description: string,
  operationKey?: string,
): Promise<{ ok: boolean }> {
  if (count <= 0) return { ok: true };
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(videoWalletsTable)
      .where(eq(videoWalletsTable.userId, userId)).for("update");
    if (!row || row.purchasedBlueprints < count) return { ok: false };
    const newBalance = row.purchasedBlueprints - count;
    const inserted = await tx.insert(videoSecondLogsTable).values({
      userId, projectId, type: "blueprint_deduction", operationKey,
      secondsChanged: 0, fromMonthly: 0, fromPurchased: 0,
      newMonthlyBalance: 0, newPurchasedBalance: 0,
      blueprintChanged: -count, newBlueprintBalance: newBalance,
      description,
    }).onConflictDoNothing({ target: videoSecondLogsTable.operationKey })
      .returning({ id: videoSecondLogsTable.id });
    // Already reserved by this operation (retry) -> no additional debit.
    if (inserted.length === 0) return { ok: true };
    await tx.update(videoWalletsTable)
      .set({ purchasedBlueprints: newBalance, updatedAt: new Date() })
      .where(eq(videoWalletsTable.userId, userId));
    return { ok: true };
  });
}

/** Restore purchased blueprint capacity after a failed generation (exactly once). */
export async function refundPurchasedBlueprints(
  userId: string,
  count: number,
  projectId: number | null,
  description: string,
  operationKey?: string,
): Promise<void> {
  if (count <= 0) return;
  await db.transaction(async (tx) => {
    const [row] = await tx.select().from(videoWalletsTable)
      .where(eq(videoWalletsTable.userId, userId)).for("update");
    if (!row) return;
    const newBalance = row.purchasedBlueprints + count;
    const inserted = await tx.insert(videoSecondLogsTable).values({
      userId, projectId, type: "blueprint_refund", operationKey,
      secondsChanged: 0, fromMonthly: 0, fromPurchased: 0,
      newMonthlyBalance: 0, newPurchasedBalance: 0,
      blueprintChanged: count, newBlueprintBalance: newBalance,
      description,
    }).onConflictDoNothing({ target: videoSecondLogsTable.operationKey })
      .returning({ id: videoSecondLogsTable.id });
    // Already refunded for this operation -> no additional credit.
    if (inserted.length === 0) return;
    await tx.update(videoWalletsTable)
      .set({ purchasedBlueprints: newBalance, updatedAt: new Date() })
      .where(eq(videoWalletsTable.userId, userId));
  });
}

export async function giftVideoSeconds(
  userId: string,
  seconds: number,
  adminUserId: string,
  note?: string,
): Promise<VideoWalletBalance> {
  await getOrCreateWallet(userId);

  const [updated] = await db
    .update(videoWalletsTable)
    .set({
      purchasedVideoSeconds: sql`purchased_video_seconds + ${seconds}`,
      totalPurchasedSeconds: sql`total_purchased_seconds + ${seconds}`,
      updatedAt: new Date(),
    })
    .where(eq(videoWalletsTable.userId, userId))
    .returning();

  if (!updated) throw new Error(`Wallet not found for user ${userId}`);

  const newMonthlyBalance = Math.max(0, updated.monthlyVideoSeconds - updated.monthlySecondsUsed);

  await db.insert(videoSecondLogsTable).values({
    userId,
    type:               "admin_gift",
    secondsChanged:     seconds,
    fromMonthly:        0,
    fromPurchased:      0,
    newMonthlyBalance,
    newPurchasedBalance: updated.purchasedVideoSeconds,
    description:        note ? `Admin gift (${adminUserId}): ${note}` : `Admin gift of ${seconds}s by ${adminUserId}`,
    amountPaidUsd:      0,
  });

  logger.info({ userId, seconds, adminUserId, note }, "Video seconds gifted by admin");
  return toBalance(updated);
}

export async function resetMonthlySecondsForUser(userId: string, plan: string, periodStart?: Date): Promise<void> {
  let monthlyAlloc  = await getMonthlySecondsByPlan(plan);
  const now           = new Date();

  // A confirmed mid-cycle upgrade prorates this period's video-seconds
  // allowance. Never overwrite that adjusted allowance with the full plan
  // allocation during a later plan sync / page refresh — only a NEW billing
  // period (handled below via shouldResetForPeriod) restores the full amount.
  if (periodStart) {
    try {
      const { getPeriodEntitlement } = await import("./periodEntitlements.js");
      const override = await getPeriodEntitlement(userId, periodStart);
      const entry = override?.allowances?.["video_seconds"];
      if (entry && typeof entry.adjusted === "number") {
        monthlyAlloc = Math.max(0, Math.floor(entry.adjusted));
      }
    } catch (err) {
      logger.warn({ err, userId, plan }, "Unable to read prorated video-seconds override - using full plan allocation");
    }
  }

  // Row-lock the wallet so concurrent/duplicate webhook deliveries serialize and
  // cannot double-allocate the monthly allowance.
  await db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(videoWalletsTable)
      .where(eq(videoWalletsTable.userId, userId))
      .for("update");

    if (!existing) {
      // Initial paid subscription: fresh wallet with zero consumed.
      await tx.insert(videoWalletsTable).values({
        userId,
        plan,
        monthlyVideoSeconds:   monthlyAlloc,
        monthlySecondsUsed:    0,
        purchasedVideoSeconds: 0,
        totalPurchasedSeconds: 0,
        totalRenderedSeconds:  0,
        lastResetAt:           now,
        billingPeriodStart:    periodStart ?? null,
      });
      await tx.insert(videoSecondLogsTable).values({
        userId,
        type:               "monthly_reset",
        secondsChanged:     monthlyAlloc,
        fromMonthly:        0,
        fromPurchased:      0,
        newMonthlyBalance:  monthlyAlloc,
        newPurchasedBalance: 0,
        description:        `Initial monthly allocation (${plan} plan)`,
      });
      logger.info({ userId, plan, monthlyAlloc }, "Video wallet created with initial monthly allocation");
      return;
    }

    // Single authoritative reset policy: replenish ONLY on a new Stripe billing
    // period. Missing period info never triggers a calendar fallback.
    const shouldReset = periodStart
      ? shouldResetForPeriod(existing.billingPeriodStart, periodStart)
      : false;

    if (shouldReset) {
      await tx
        .update(videoWalletsTable)
        .set({ plan, monthlyVideoSeconds: monthlyAlloc, monthlySecondsUsed: 0, lastResetAt: now, billingPeriodStart: periodStart ?? null, updatedAt: new Date() })
        .where(eq(videoWalletsTable.userId, userId));
    } else {
      await tx
        .update(videoWalletsTable)
        .set({ plan, monthlyVideoSeconds: monthlyAlloc, updatedAt: new Date() })
        .where(eq(videoWalletsTable.userId, userId));
    }

    const newUsed = shouldReset ? 0 : existing.monthlySecondsUsed;
    await tx.insert(videoSecondLogsTable).values({
      userId,
      type:               shouldReset ? "monthly_reset" : "monthly_sync",
      secondsChanged:     shouldReset ? monthlyAlloc : 0,
      fromMonthly:        0,
      fromPurchased:      0,
      newMonthlyBalance:  Math.max(0, monthlyAlloc - newUsed),
      newPurchasedBalance: existing.purchasedVideoSeconds,
      description:        shouldReset
        ? `Monthly reset on subscription renewal (${plan} plan)`
        : `Plan sync without reset (${plan} plan)`,
    });

    logger.info({ userId, plan, monthlyAlloc, shouldReset, periodStart }, "Video wallet synced on subscription event");
  });
}

// ── Segment refinement billing ───────────────────────────────────────────────
// A refinement is a *separate* billable operation from the original render, so
// it uses its own log types. The render ledger is keyed one-deduction-per-video;
// reusing type "deduction"/"refund" would silently no-op (and refund the wrong
// charge). These types are free-form text, so no migration is required.
const REFINE_DEDUCTION_TYPE = "refine_deduction";
const REFINE_REFUND_TYPE = "refine_refund";

export async function deductRefineVideoSeconds(
  userId: string,
  seconds: number,
  videoId: number,
  projectId: number,
  description: string,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(videoWalletsTable).where(eq(videoWalletsTable.userId, userId)).for("update");
    if (!row) return false;
    const monthlyAvail = Math.max(0, row.monthlyVideoSeconds - row.monthlySecondsUsed);
    if (monthlyAvail + row.purchasedVideoSeconds < seconds) return false;
    const fromMonthly = Math.min(seconds, monthlyAvail);
    const fromPurchased = Math.max(0, seconds - fromMonthly);
    await tx.update(videoWalletsTable).set({
      monthlySecondsUsed: row.monthlySecondsUsed + fromMonthly,
      purchasedVideoSeconds: Math.max(0, row.purchasedVideoSeconds - fromPurchased),
      totalRenderedSeconds: row.totalRenderedSeconds + seconds,
      updatedAt: new Date(),
    }).where(eq(videoWalletsTable.userId, userId));
    await tx.insert(videoSecondLogsTable).values({
      userId, videoId, projectId, type: REFINE_DEDUCTION_TYPE, secondsChanged: -seconds,
      fromMonthly, fromPurchased,
      newMonthlyBalance: monthlyAvail - fromMonthly,
      newPurchasedBalance: Math.max(0, row.purchasedVideoSeconds - fromPurchased),
      description,
    });
    return true;
  });
}

export async function refundRefineVideoSeconds(
  userId: string,
  refundTarget: number,
  videoId: number,
  projectId: number,
  description: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    const [wallet] = await tx.select().from(videoWalletsTable).where(eq(videoWalletsTable.userId, userId)).for("update");
    if (!wallet) return;
    const deductions = await tx.select().from(videoSecondLogsTable).where(and(
      eq(videoSecondLogsTable.userId, userId), eq(videoSecondLogsTable.videoId, videoId), eq(videoSecondLogsTable.type, REFINE_DEDUCTION_TYPE),
    ));
    if (deductions.length === 0) return;
    const totalDeducted = deductions.reduce((sum, r) => sum + (-r.secondsChanged), 0);
    const refunds = await tx.select().from(videoSecondLogsTable).where(and(
      eq(videoSecondLogsTable.userId, userId), eq(videoSecondLogsTable.videoId, videoId), eq(videoSecondLogsTable.type, REFINE_REFUND_TYPE),
    ));
    const alreadyRefunded = refunds.reduce((sum, r) => sum + r.secondsChanged, 0);
    const target = Math.min(Math.max(0, refundTarget), totalDeducted);
    const delta = target - alreadyRefunded;
    if (delta <= 0) return;
    const deductedMonthly = deductions.reduce((sum, r) => sum + r.fromMonthly, 0);
    const fromMonthly = Math.min(delta, deductedMonthly);
    const fromPurchased = delta - fromMonthly;
    await tx.update(videoWalletsTable).set({
      monthlySecondsUsed: Math.max(0, wallet.monthlySecondsUsed - fromMonthly),
      purchasedVideoSeconds: wallet.purchasedVideoSeconds + fromPurchased,
      totalRenderedSeconds: Math.max(0, wallet.totalRenderedSeconds - delta),
      updatedAt: new Date(),
    }).where(eq(videoWalletsTable.userId, userId));
    await tx.insert(videoSecondLogsTable).values({
      userId, videoId, projectId, type: REFINE_REFUND_TYPE, secondsChanged: delta,
      fromMonthly, fromPurchased,
      newMonthlyBalance: Math.max(0, wallet.monthlyVideoSeconds - (wallet.monthlySecondsUsed - fromMonthly)),
      newPurchasedBalance: wallet.purchasedVideoSeconds + fromPurchased,
      description,
    });
  });
}
