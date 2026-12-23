import { and, eq, lt } from "drizzle-orm";
import { db, subscriptionPeriodEntitlementsTable } from "@workspace/db";

/**
 * Period-scoped entitlement overrides (adjustment side of a mid-cycle upgrade).
 * Kept dependency-free (no PLAN_LIMITS import) so quota resolvers can read the
 * override without creating an import cycle.
 */

export interface AllowanceEntry {
  base: number | null;
  limit: number | null;
  additional: number | null;
  adjusted: number | null;
}

export type AllowanceMap = Record<string, AllowanceEntry>;

export async function getPeriodEntitlement(
  userId: string,
  periodStart: Date,
): Promise<{ plan: string; allowances: AllowanceMap } | null> {
  const [row] = await db
    .select()
    .from(subscriptionPeriodEntitlementsTable)
    .where(
      and(
        eq(subscriptionPeriodEntitlementsTable.userId, userId),
        eq(subscriptionPeriodEntitlementsTable.periodStart, periodStart),
      ),
    );
  if (!row) return null;
  return { plan: row.plan, allowances: (row.allowances ?? {}) as AllowanceMap };
}

/**
 * Effective limit for a feature in the current billing period:
 *  - the prorated override, floored to whole usable units, when present
 *  - `null` when the override explicitly grants unlimited
 *  - otherwise the caller's plan allowance (fallback)
 */
export async function resolveEffectiveLimit(params: {
  userId: string;
  feature: string;
  periodStart: Date;
  fallback: number | null;
  override?: { allowances: AllowanceMap } | null;
}): Promise<number | null> {
  const override =
    params.override !== undefined
      ? params.override
      : await getPeriodEntitlement(params.userId, params.periodStart);

  const entry = override?.allowances?.[params.feature];
  if (entry) {
    if (entry.adjusted === null) return null;
    if (typeof entry.adjusted === "number") return Math.floor(entry.adjusted);
  }
  return params.fallback;
}

/** Drop overrides from previous billing periods (called on a confirmed renewal). */
export async function clearStalePeriodEntitlements(
  userId: string,
  newPeriodStart: Date,
): Promise<number> {
  const deleted = await db
    .delete(subscriptionPeriodEntitlementsTable)
    .where(
      and(
        eq(subscriptionPeriodEntitlementsTable.userId, userId),
        lt(subscriptionPeriodEntitlementsTable.periodStart, newPeriodStart),
      ),
    )
    .returning({ periodStart: subscriptionPeriodEntitlementsTable.periodStart });
  return deleted.length;
}

/**
 * Upsert an in-period allowance override. Accepts a transaction handle so the
 * override can be written atomically with the rest of a paid upgrade.
 */
export async function upsertPeriodEntitlement(
  params: {
    userId: string;
    periodStart: Date;
    periodEnd: Date | null;
    plan: string;
    allowances: AllowanceMap;
  },
  tx?: typeof db,
): Promise<void> {
  const runner = tx ?? db;
  await runner
    .insert(subscriptionPeriodEntitlementsTable)
    .values({
      userId: params.userId,
      periodStart: params.periodStart,
      periodEnd: params.periodEnd,
      plan: params.plan,
      allowances: params.allowances,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [subscriptionPeriodEntitlementsTable.userId, subscriptionPeriodEntitlementsTable.periodStart],
      set: {
        plan: params.plan,
        periodEnd: params.periodEnd,
        allowances: params.allowances,
        updatedAt: new Date(),
      },
    });
}
