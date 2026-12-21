import { db, trialTextSpendTable, trialTextOperationsTable } from "@workspace/db";
import { eq, sql } from "drizzle-orm";
import {
  getTrialExpenditureCeilingUsd,
  getTrialSoftThresholdUsd,
} from "./textProviderConfig.js";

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

export interface TrialReservation {
  operationKey: string;
  reservedUsd: number;
  duplicate: boolean;
  status: "reserved" | "reconciled" | "released";
}

/**
 * Transactionally reserve an upper-bound cost against the $0.14 ceiling.
 * Atomic first-use: INSERT ON CONFLICT DO NOTHING then SELECT FOR UPDATE so two
 * simultaneous first requests cannot both observe an empty ledger.
 * Operation-keyed: a retry of the same operationKey is idempotent and never
 * double-reserves or double-executes.
 */
export async function reserveTrialTextSpend(
  userId: string,
  estimatedMaxCostUsd: number,
  operationKey: string,
  opts: { essential?: boolean } = {},
): Promise<TrialReservation> {
  const ceiling = getTrialExpenditureCeilingUsd();
  const soft = getTrialSoftThresholdUsd();
  const est = Math.max(0, estimatedMaxCostUsd);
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
      if (existing.status === "reserved" || existing.status === "reconciled") {
        throw new TrialDuplicateOperationError(operationKey, existing.status);
      }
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

    await tx.insert(trialTextOperationsTable).values({
      operationKey,
      userId,
      reservedUsd: est,
      actualUsd: 0,
      status: "reserved",
    });

    return { operationKey, reservedUsd: est, duplicate: false, status: "reserved" as const };
  });
}

export async function reconcileTrialTextSpend(
  userId: string,
  operationKey: string,
  reservedUsd: number,
  actualCostUsd: number,
): Promise<void> {
  const est = Math.max(0, reservedUsd);
  const actual = Math.max(0, actualCostUsd);
  await db.transaction(async (tx) => {
    await tx
      .update(trialTextSpendTable)
      .set({
        reservedUsd: sql`GREATEST(0, reserved_usd - ${est})`,
        spentUsd: sql`spent_usd + ${actual}`,
        updatedAt: new Date(),
      })
      .where(eq(trialTextSpendTable.userId, userId));
    await tx
      .update(trialTextOperationsTable)
      .set({ status: "reconciled", actualUsd: actual, updatedAt: new Date() })
      .where(eq(trialTextOperationsTable.operationKey, operationKey));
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
  await db.transaction(async (tx) => {
    await tx
      .update(trialTextSpendTable)
      .set({
        reservedUsd: sql`GREATEST(0, reserved_usd - ${est})`,
        spentUsd: sql`spent_usd + ${actual}`,
        updatedAt: new Date(),
      })
      .where(eq(trialTextSpendTable.userId, userId));
    await tx
      .update(trialTextOperationsTable)
      .set({
        status: actual > 0 ? "reconciled" : "released",
        actualUsd: actual,
        updatedAt: new Date(),
      })
      .where(eq(trialTextOperationsTable.operationKey, operationKey));
  });
}

export async function getTrialTextSpend(userId: string): Promise<{ spentUsd: number; reservedUsd: number }> {
  const [row] = await db
    .select()
    .from(trialTextSpendTable)
    .where(eq(trialTextSpendTable.userId, userId));
  return { spentUsd: row?.spentUsd ?? 0, reservedUsd: row?.reservedUsd ?? 0 };
}
