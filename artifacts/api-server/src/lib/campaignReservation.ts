import pino from "pino";
import { db, planUsageTable, campaignReservationsTable, trialTextOperationsTable } from "@workspace/db";
import { eq, and, lt, sql } from "drizzle-orm";
import {
  PLAN_LIMITS,
  FEATURE_LABELS,
  resolvePeriodStart,
  type PlanFeature,
  type PaidPlan,
} from "./planLimits.js";

export type ReservationItem = { feature: PlanFeature; amount: number };

export type CampaignDeliverableIds = {
  campaignId: number;
  socialIds: number[];
  emailIds: number[];
  adIds: number[];
};

export type ReserveResult =
  | { ok: true; reservationId: number; status: "reserved" | "finalized" | "released"; replay: boolean; result?: CampaignDeliverableIds | null }
  | { ok: false; message: string; conflict?: boolean };

/**
 * Atomically reserve every selected channel's quota in a single transaction.
 * Rows are locked in deterministic (feature-sorted) order so two concurrent
 * submissions cannot both spend the final allowance, and the operation-keyed
 * ledger makes retries idempotent (a replay returns the existing reservation).
 */
export async function reserveCampaignQuota(opts: {
  operationKey: string;
  userId: string;
  plan: string;
  projectId: number;
  items: ReservationItem[];
  contentHash?: string;
  bypassQuota?: boolean;
}): Promise<ReserveResult> {
  const { operationKey, userId, plan, projectId, items, contentHash } = opts;
  if (items.length === 0) return { ok: true, reservationId: 0, status: "finalized", replay: false };

  const periodStart = await resolvePeriodStart(userId);
  const planLimits = PLAN_LIMITS[plan as PaidPlan];
  // Prorated in-period override from a mid-cycle upgrade (see periodEntitlements).
  const { getPeriodEntitlement } = await import("./periodEntitlements.js");
  const entitlementOverride = planLimits ? await getPeriodEntitlement(userId, periodStart) : null;
  if (!planLimits) {
    return { ok: false, message: "Your plan does not include this feature. Upgrade your plan to continue." };
  }

  // Deterministic order avoids deadlocks between concurrent multi-channel requests.
  const sorted = (opts.bypassQuota ? [] : [...items]).sort((a, b) => a.feature.localeCompare(b.feature));

  return db.transaction(async (tx) => {
    // Serialize first use too: a missing usage row cannot be locked FOR UPDATE.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${userId}, 0))`);
    // Idempotency: a replayed operation returns the existing reservation without
    // consuming anything again.
    const [existing] = await tx
      .select({
        id: campaignReservationsTable.id,
        status: campaignReservationsTable.status,
        contentHash: campaignReservationsTable.contentHash,
        resultJson: campaignReservationsTable.resultJson,
      })
      .from(campaignReservationsTable)
      .where(eq(campaignReservationsTable.operationKey, operationKey))
      .for("update");
    if (existing) {
      if (contentHash && existing.contentHash && existing.contentHash !== contentHash) {
        return {
          ok: false,
          conflict: true,
          message: "This operation key was already used for a different campaign request.",
        };
      }
      const status = (existing.status as "reserved" | "finalized" | "released") ?? "reserved";
      return {
        ok: true,
        reservationId: existing.id,
        status,
        replay: true,
        result: (existing.resultJson as CampaignDeliverableIds | null) ?? null,
      };
    }

    // Phase 1 - lock all feature rows and validate limits before any mutation.
    for (const item of sorted) {
      const [row] = await tx
        .select({ count: planUsageTable.count })
        .from(planUsageTable)
        .where(
          and(
            eq(planUsageTable.userId, userId),
            eq(planUsageTable.feature, item.feature),
            eq(planUsageTable.periodStart, periodStart),
          ),
        )
        .for("update");

      const current = row?.count ?? 0;
      let limit = planLimits[item.feature];
      const overrideEntry = entitlementOverride?.allowances?.[item.feature];
      if (overrideEntry) {
        limit = overrideEntry.adjusted === null ? null : Math.floor(overrideEntry.adjusted as number);
      }
      if (limit !== null && limit !== undefined && current + item.amount > limit) {
        return {
          ok: false,
          message: `Monthly limit reached: ${FEATURE_LABELS[item.feature] ?? item.feature} is limited to ${limit} per month on your plan.`,
        };
      }
    }

    // Phase 2 - apply increments (same locked rows).
    for (const item of sorted) {
      const [row] = await tx
        .select({ id: planUsageTable.id, count: planUsageTable.count })
        .from(planUsageTable)
        .where(
          and(
            eq(planUsageTable.userId, userId),
            eq(planUsageTable.feature, item.feature),
            eq(planUsageTable.periodStart, periodStart),
          ),
        )
        .for("update");

      if (row) {
        await tx
          .update(planUsageTable)
          .set({ count: row.count + item.amount })
          .where(eq(planUsageTable.id, row.id));
      } else {
        await tx.insert(planUsageTable).values({
          userId,
          projectId,
          feature: item.feature,
          count: item.amount,
          periodStart,
        });
      }
    }

    const [res] = await tx
      .insert(campaignReservationsTable)
      .values({ operationKey, userId, projectId, periodStart, items: sorted, status: "reserved", contentHash: contentHash ?? null })
      .returning({ id: campaignReservationsTable.id });

    return { ok: true, reservationId: res.id, status: "reserved" as const, replay: false };
  });
}

/** Mark a reservation as durably committed after successful generation. */
export async function finalizeCampaignReservation(
  operationKey: string,
  result?: CampaignDeliverableIds | null,
): Promise<boolean> {
  const rows = await db
    .update(campaignReservationsTable)
    .set({
      status: "finalized",
      finalizedAt: new Date(),
      updatedAt: new Date(),
      ...(result ? { resultJson: result } : {}),
    })
    .where(
      and(
        eq(campaignReservationsTable.operationKey, operationKey),
        eq(campaignReservationsTable.status, "reserved"),
      ),
    )
    .returning({ id: campaignReservationsTable.id });
  return rows.length > 0;
}

export async function heartbeatCampaignReservation(operationKey: string): Promise<void> {
  await db
    .update(campaignReservationsTable)
    .set({ updatedAt: new Date() })
    .where(
      and(
        eq(campaignReservationsTable.operationKey, operationKey),
        eq(campaignReservationsTable.status, "reserved"),
      ),
    );
}

/** Release a reservation exactly once (idempotent), restoring each channel. */
export async function releaseCampaignReservation(operationKey: string): Promise<void> {
  await db.transaction(async (tx) => {
    const [res] = await tx
      .select()
      .from(campaignReservationsTable)
      .where(eq(campaignReservationsTable.operationKey, operationKey))
      .for("update");
    if (!res || res.status !== "reserved") return;

    for (const item of res.items) {
      const [row] = await tx
        .select({ id: planUsageTable.id, count: planUsageTable.count })
        .from(planUsageTable)
        .where(
          and(
            eq(planUsageTable.userId, res.userId),
            eq(planUsageTable.feature, item.feature),
            eq(planUsageTable.periodStart, res.periodStart),
          ),
        )
        .for("update");
      if (row) {
        await tx
          .update(planUsageTable)
          .set({ count: Math.max(0, row.count - item.amount) })
          .where(eq(planUsageTable.id, row.id));
      }
    }

    await tx
      .update(campaignReservationsTable)
      .set({ status: "released", releasedAt: new Date(), updatedAt: new Date() })
      .where(eq(campaignReservationsTable.id, res.id));
  });
}

/** Release abandoned `reserved` reservations older than `olderThanMs` (default 30m). */
export async function reconcileStaleCampaignReservations(olderThanMs = 30 * 60 * 1000): Promise<number> {
  const cutoff = new Date(Date.now() - olderThanMs);
  const stale = await db
    .select({
      operationKey: campaignReservationsTable.operationKey,
      projectId: campaignReservationsTable.projectId,
    })
    .from(campaignReservationsTable)
    .where(
      and(
        eq(campaignReservationsTable.status, "reserved"),
        // Heartbeats refresh updatedAt. createdAt must not be used — a long
        // in-flight paid campaign would otherwise be released by stale recovery.
        lt(campaignReservationsTable.updatedAt, cutoff),
      ),
    )
    .limit(100);

  let released = 0;
  for (const row of stale) {
    // Never release a campaign whose child trial operations are still in-flight.
    if (row.projectId != null) {
      const [active] = await db
        .select({ id: trialTextOperationsTable.id })
        .from(trialTextOperationsTable)
        .where(
          and(
            eq(trialTextOperationsTable.projectId, row.projectId),
            eq(trialTextOperationsTable.status, "reserved"),
          ),
        )
        .limit(1);
      if (active) continue;
    }
    await releaseCampaignReservation(row.operationKey);
    released += 1;
  }
  return released;
}


const campaignRecoveryLogger = pino({ name: "campaignReservationRecovery" });

/**
 * Scheduled worker that reconciles abandoned campaign reservations. Guards
 * against overlapping runs, performs an immediate recovery pass at startup
 * (restart recovery), and unrefs the timer so it never blocks shutdown.
 */
let campaignRecoveryRunning = false;
export function startCampaignReservationRecovery(
  intervalMs = 10 * 60 * 1000,
  staleAfterMs = 30 * 60 * 1000,
): NodeJS.Timeout {
  const run = async (): Promise<void> => {
    if (campaignRecoveryRunning) return; // prevent overlapping execution
    campaignRecoveryRunning = true;
    try {
      const released = await reconcileStaleCampaignReservations(staleAfterMs);
      if (released > 0) {
        campaignRecoveryLogger.warn({ released }, "[CampaignReservation] released stale reservations");
      }
    } catch (err) {
      campaignRecoveryLogger.error({ err }, "[CampaignReservation] recovery cycle failed");
    } finally {
      campaignRecoveryRunning = false;
    }
  };

  campaignRecoveryLogger.info({ intervalMs, staleAfterMs }, "[CampaignReservation] starting recovery worker");
  void run(); // immediate startup/restart recovery pass

  const interval = setInterval(() => { void run(); }, intervalMs);
  interval.unref();
  return interval;
}
