import { db, trialTextSpendTable } from "@workspace/db";
import { eq, sql } from "drizzle-orm";
import { getTrialExpenditureCeilingUsd } from "./textProviderConfig.js";

export class TrialBudgetExceededError extends Error {
  constructor(
    public readonly ceilingUsd: number,
    public readonly spentUsd: number,
    public readonly requestedUsd: number,
  ) {
    super(
      `Free-trial AI budget reached (${spentUsd.toFixed(4)}/${ceilingUsd.toFixed(4)} USD). ` +
        "Upgrade to keep generating.",
    );
    this.name = "TrialBudgetExceededError";
  }
}

/**
 * Transactionally reserve an upper-bound cost estimate before any billable
 * trial provider execution. A row lock serializes concurrent requests so two
 * simultaneous calls can never both pass the ceiling.
 */
export async function reserveTrialTextSpend(userId: string, estimatedMaxCostUsd: number): Promise<void> {
  const ceiling = getTrialExpenditureCeilingUsd();
  if (ceiling <= 0) {
    throw new TrialBudgetExceededError(0, 0, estimatedMaxCostUsd);
  }
  const est = Math.max(0, estimatedMaxCostUsd);

  await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(trialTextSpendTable)
      .where(eq(trialTextSpendTable.userId, userId))
      .for("update");

    const spent = row?.spentUsd ?? 0;
    const reserved = row?.reservedUsd ?? 0;

    if (spent + reserved + est > ceiling + 1e-9) {
      throw new TrialBudgetExceededError(ceiling, spent + reserved, est);
    }

    if (row) {
      await tx
        .update(trialTextSpendTable)
        .set({
          reservedUsd: reserved + est,
          reservationCount: (row.reservationCount ?? 0) + 1,
          updatedAt: new Date(),
        })
        .where(eq(trialTextSpendTable.userId, userId));
    } else {
      await tx.insert(trialTextSpendTable).values({
        userId,
        trialStartedAt: new Date(),
        reservedUsd: est,
        spentUsd: 0,
        reservationCount: 1,
      });
    }
  });
}

/**
 * After execution, replace the reserved upper bound with the actual cost:
 * release the reservation and commit the real spend.
 */
export async function reconcileTrialTextSpend(
  userId: string,
  reservedUsd: number,
  actualCostUsd: number,
): Promise<void> {
  const est = Math.max(0, reservedUsd);
  const actual = Math.max(0, actualCostUsd);
  await db
    .update(trialTextSpendTable)
    .set({
      reservedUsd: sql`GREATEST(0, reserved_usd - ${est})`,
      spentUsd: sql`spent_usd + ${actual}`,
      updatedAt: new Date(),
    })
    .where(eq(trialTextSpendTable.userId, userId));
}

/** Release a reservation without recording spend (transport failed pre-execution). */
export async function releaseTrialTextSpend(userId: string, reservedUsd: number): Promise<void> {
  const est = Math.max(0, reservedUsd);
  await db
    .update(trialTextSpendTable)
    .set({
      reservedUsd: sql`GREATEST(0, reserved_usd - ${est})`,
      updatedAt: new Date(),
    })
    .where(eq(trialTextSpendTable.userId, userId));
}

export async function getTrialTextSpend(userId: string): Promise<{ spentUsd: number; reservedUsd: number }> {
  const [row] = await db
    .select()
    .from(trialTextSpendTable)
    .where(eq(trialTextSpendTable.userId, userId));
  return { spentUsd: row?.spentUsd ?? 0, reservedUsd: row?.reservedUsd ?? 0 };
}
