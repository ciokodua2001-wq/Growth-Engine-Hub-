import { db, trialTextSpendTable, trialTextOperationsTable, campaignReservationsTable } from "@workspace/db";
import { and, eq, lt, sql } from "drizzle-orm";
import pino from "pino";
import {
  getTrialExpenditureCeilingUsd,
  getTrialExpenditureTargetUsd,
  getTrialSoftThresholdUsd,
} from "./textProviderConfig.js";

const trialRecoveryLogger = pino({ name: "trialTextRecovery" });

/** Structured JSON responses need at least this many output tokens. Never shrink below it to chase the $0.09 target. */
export const STRUCTURED_JSON_TOKEN_FLOOR = 2048;

/**
 * Size trial maxTokens toward the $0.09 expenditure *target* without truncating JSON.
 * Explicit caller maxTokens is never reduced. When remaining-to-target cannot fund
 * the JSON floor, keep the floor and let the $0.11 restriction / $0.14 ceiling decide.
 */
export function sizeTrialMaxTokens(opts: {
  requestedMaxTokens?: number;
  inputTokensBound: number;
  costPerInputToken: number;
  costPerOutputToken: number;
  committedUsd: number;
  targetUsd?: number;
}): { maxTokens: number; estimatedUsd: number; managedTowardTarget: boolean } {
  const target = opts.targetUsd ?? getTrialExpenditureTargetUsd();
  const floor = STRUCTURED_JSON_TOKEN_FLOOR;
  const qualityDefault = Math.max(floor, 4096);
  let maxTokens: number;
  let managedTowardTarget = false;
  if (opts.requestedMaxTokens != null) {
    maxTokens = opts.requestedMaxTokens;
  } else {
    maxTokens = qualityDefault;
    const remaining = Math.max(0, target - Math.max(0, opts.committedUsd));
    const inputCost = Math.max(0, opts.inputTokensBound) * opts.costPerInputToken;
    const outRate = opts.costPerOutputToken;
    if (outRate > 0 && remaining > inputCost) {
      const affordable = Math.floor((remaining - inputCost) / outRate);
      if (affordable >= floor) {
        maxTokens = Math.min(maxTokens, affordable);
        managedTowardTarget = true;
      }
    }
    maxTokens = Math.max(maxTokens, floor);
  }
  const estimatedUsd =
    Math.max(0, opts.inputTokensBound) * opts.costPerInputToken +
    Math.max(0, maxTokens) * opts.costPerOutputToken;
  return { maxTokens, estimatedUsd, managedTowardTarget };
}

const FRIENDLY_CEILING =
  "You've reached the free-trial AI limit. Upgrade to keep generating.";
const FRIENDLY_SOFT =
  "Your free-trial AI allowance is running low. Upgrade to keep using every feature, or stick to essential generation.";

export class TrialBudgetExceededError extends Error {
  constructor(
    public readonly ceilingUsd: number,
    public readonly spentUsd: number,
    public readonly requestedUsd: number,
  ) {
    super(FRIENDLY_CEILING);
    this.name = "TrialBudgetExceededError";
  }
}

export class TrialSoftRestrictedError extends Error {
  constructor(
    public readonly softUsd: number,
    public readonly spentUsd: number,
  ) {
    super(FRIENDLY_SOFT);
    this.name = "TrialSoftRestrictedError";
  }
}

export class TrialDuplicateOperationError extends Error {
  constructor(public readonly operationKey: string, public readonly status: string) {
    super("This operation has already been processed.");
    this.name = "TrialDuplicateOperationError";
  }
}

export class TrialConflictingOperationError extends Error {
  constructor(public readonly operationKey: string) {
    super("This operation key was already used with different request content.");
    this.name = "TrialConflictingOperationError";
  }
}

export interface TrialReservation {
  operationKey: string;
  reservedUsd: number;
  duplicate: boolean;
  status: "reserved" | "reconciled" | "released";
  resultJson?: unknown;
}

export async function lookupTrialOperation(operationKey: string) {
  const [row] = await db
    .select()
    .from(trialTextOperationsTable)
    .where(eq(trialTextOperationsTable.operationKey, operationKey));
  return row ?? null;
}

export async function reserveTrialTextSpend(
  userId: string,
  estimatedMaxCostUsd: number,
  operationKey: string,
  opts: { essential?: boolean; contentHash?: string; projectId?: number | null } = {},
): Promise<TrialReservation> {
  const ceiling = getTrialExpenditureCeilingUsd();
  const soft = getTrialSoftThresholdUsd();
  const est = Math.max(0, estimatedMaxCostUsd);
  const hash = opts.contentHash ?? "";
  if (ceiling <= 0) throw new TrialBudgetExceededError(0, 0, est);

  return db.transaction(async (tx) => {
    await tx
      .insert(trialTextSpendTable)
      .values({ userId, reservedUsd: 0, spentUsd: 0, reservationCount: 0 })
      .onConflictDoNothing();

    const [row] = await tx
      .select()
      .from(trialTextSpendTable)
      .where(eq(trialTextSpendTable.userId, userId))
      .for("update");
    if (!row) throw new Error("trial spend ledger row missing after atomic init");

    const [existing] = await tx
      .select()
      .from(trialTextOperationsTable)
      .where(eq(trialTextOperationsTable.operationKey, operationKey));
    if (existing) {
      if (hash && existing.contentHash && existing.contentHash !== hash) {
        throw new TrialConflictingOperationError(operationKey);
      }
      if (existing.status === "reconciled") {
        return {
          operationKey,
          reservedUsd: existing.reservedUsd,
          duplicate: true,
          status: "reconciled" as const,
          resultJson: existing.resultJson,
        };
      }
      throw new TrialDuplicateOperationError(operationKey, existing.status);
    }

    const spent = row.spentUsd ?? 0;
    const reserved = row.reservedUsd ?? 0;
    const committed = spent + reserved;

    if (!opts.essential && committed >= soft - 1e-9) {
      throw new TrialSoftRestrictedError(soft, committed);
    }
    if (committed + est > ceiling + 1e-9) {
      throw new TrialBudgetExceededError(ceiling, committed, est);
    }

    await tx
      .update(trialTextSpendTable)
      .set({
        reservedUsd: reserved + est,
        reservationCount: (row.reservationCount ?? 0) + 1,
        updatedAt: new Date(),
      })
      .where(eq(trialTextSpendTable.userId, userId));

    try {
      await tx.insert(trialTextOperationsTable).values({
        operationKey,
        userId,
        projectId: opts.projectId ?? null,
        contentHash: hash,
        reservedUsd: est,
        actualUsd: 0,
        status: "reserved",
      });
    } catch (err) {
      const [raced] = await tx
        .select()
        .from(trialTextOperationsTable)
        .where(eq(trialTextOperationsTable.operationKey, operationKey));
      if (raced) {
        if (hash && raced.contentHash && raced.contentHash !== hash) {
          throw new TrialConflictingOperationError(operationKey);
        }
        if (raced.status === "reconciled") {
          return {
            operationKey,
            reservedUsd: raced.reservedUsd,
            duplicate: true,
            status: "reconciled" as const,
            resultJson: raced.resultJson,
          };
        }
        throw new TrialDuplicateOperationError(operationKey, raced.status);
      }
      throw err;
    }

    return { operationKey, reservedUsd: est, duplicate: false, status: "reserved" as const };
  });
}

export async function reconcileTrialTextSpend(
  userId: string,
  operationKey: string,
  reservedUsd: number,
  actualCostUsd: number,
  resultJson?: unknown,
): Promise<void> {
  const est = Math.max(0, reservedUsd);
  const actual = Math.max(0, actualCostUsd);
  await db.transaction(async (tx) => {
    const updated = await tx
      .update(trialTextOperationsTable)
      .set({
        status: "reconciled",
        actualUsd: actual,
        resultJson: resultJson ?? undefined,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(trialTextOperationsTable.operationKey, operationKey),
          eq(trialTextOperationsTable.status, "reserved"),
        ),
      )
      .returning({ id: trialTextOperationsTable.id });
    if (updated.length === 0) return; // exactly-once
    await tx
      .update(trialTextSpendTable)
      .set({
        reservedUsd: sql`GREATEST(0, reserved_usd - ${est})`,
        spentUsd: sql`spent_usd + ${actual}`,
        updatedAt: new Date(),
      })
      .where(eq(trialTextSpendTable.userId, userId));
  });
}

export async function releaseTrialTextSpend(
  userId: string,
  operationKey: string,
  reservedUsd: number,
  actualCostUsd = 0,
): Promise<void> {
  const est = Math.max(0, reservedUsd);
  const actual = Math.max(0, actualCostUsd);
  const nextStatus = actual > 0 ? "reconciled" : "released";
  await db.transaction(async (tx) => {
    const updated = await tx
      .update(trialTextOperationsTable)
      .set({
        status: nextStatus,
        actualUsd: actual,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(trialTextOperationsTable.operationKey, operationKey),
          eq(trialTextOperationsTable.status, "reserved"),
        ),
      )
      .returning({ id: trialTextOperationsTable.id });
    if (updated.length === 0) return;
    await tx
      .update(trialTextSpendTable)
      .set({
        reservedUsd: sql`GREATEST(0, reserved_usd - ${est})`,
        spentUsd: sql`spent_usd + ${actual}`,
        updatedAt: new Date(),
      })
      .where(eq(trialTextSpendTable.userId, userId));
  });
}

/** Interrupted reservations: commit uncertain spend, never re-execute the provider. */
export async function recoverStaleTrialReservations(maxAgeMs = 15 * 60 * 1000): Promise<number> {
  const cutoff = new Date(Date.now() - maxAgeMs);
  const stale = await db
    .select()
    .from(trialTextOperationsTable)
    .where(
      and(
        eq(trialTextOperationsTable.status, "reserved"),
        lt(trialTextOperationsTable.updatedAt, cutoff),
      ),
    );
  let recovered = 0;
  for (const row of stale) {
    if (row.projectId != null) {
      const [activeCampaign] = await db
        .select({ id: campaignReservationsTable.id })
        .from(campaignReservationsTable)
        .where(
          and(
            eq(campaignReservationsTable.projectId, row.projectId),
            eq(campaignReservationsTable.status, "reserved"),
          ),
        )
        .limit(1);
      if (activeCampaign) continue; // protect in-flight campaign generation
    }
    await reconcileTrialTextSpend(row.userId, row.operationKey, row.reservedUsd, row.reservedUsd);
    recovered += 1;
  }
  return recovered;
}

export async function getTrialTextSpend(userId: string): Promise<{ spentUsd: number; reservedUsd: number }> {
  const [row] = await db
    .select()
    .from(trialTextSpendTable)
    .where(eq(trialTextSpendTable.userId, userId));
  return { spentUsd: row?.spentUsd ?? 0, reservedUsd: row?.reservedUsd ?? 0 };
}

let trialRecoveryRunning = false;

/** Scheduled recovery of interrupted trial operations. Never re-executes the provider. */
export function startTrialTextRecovery(
  intervalMs = 10 * 60 * 1000,
  staleAfterMs = 15 * 60 * 1000,
): NodeJS.Timeout {
  const run = async (): Promise<void> => {
    if (trialRecoveryRunning) return;
    trialRecoveryRunning = true;
    try {
      const recovered = await recoverStaleTrialReservations(staleAfterMs);
      if (recovered > 0) {
        trialRecoveryLogger.warn({ recovered }, "[TrialBudget] recovered stale trial reservations");
      }
    } catch (err) {
      trialRecoveryLogger.error({ err }, "[TrialBudget] recovery cycle failed");
    } finally {
      trialRecoveryRunning = false;
    }
  };

  trialRecoveryLogger.info({ intervalMs, staleAfterMs }, "[TrialBudget] starting recovery worker");
  void run();
  const interval = setInterval(() => { void run(); }, intervalMs);
  interval.unref();
  return interval;
}

