/**
 * Authoritative server-generated upgrade quotations.
 *
 * A quotation is the ONLY thing a customer can confirm. It binds:
 *  - the authenticated account, Stripe customer, subscription and item,
 *  - the current/destination price and plan,
 *  - the authoritative billing-period timestamps and proration timestamp,
 *  - Stripe's own invoice preview (money) and the allowance maths (capacity),
 *  - the usage snapshot at quote time,
 *  - a 5-minute validity window.
 *
 * Nothing financial is accepted from the client: not the proration timestamp,
 * not the amount, not the plan.
 */
import { randomUUID } from "node:crypto";
import type Stripe from "stripe";
import { and, eq, isNull } from "drizzle-orm";
import { db, subscriptionQuotationsTable } from "@workspace/db";
import { computeProratedAllowances, fullAllowanceMaps, snapshotConsumption } from "./entitlementReconciliation.js";
import { getPeriodEntitlement } from "./periodEntitlements.js";
import { computeRemainingFraction } from "./entitlementReconciliation.js";
import { logger } from "./logger.js";

export const QUOTATION_TTL_MS = 5 * 60 * 1000;

export interface QuotationPreview {
  prorationBehavior: "always_invoice";
  prorationDate: number;
  currency: string;
  currentPlan: string | null;
  targetPlan: string;
  currentRecurringCents: number;
  newRecurringCents: number;
  unusedCreditCents: number;
  additionalChargeCents: number;
  netProrationCents: number;
  dueTodayCents: number;
  nextInvoiceTotalCents: number;
  effectiveImmediately: true;
  periodStart: number | null;
  periodEnd: number | null;
  remainingFraction: number;
  remainingDays: number;
  prorationLines: Array<{ description: string; amountCents: number; source: string }>;
  /** True when Stripe returned a preview we could fully account for. */
  amountsAuthoritative: boolean;
}

/**
 * A proration line, across both Stripe shapes:
 *  - legacy/current top-level `proration: true`
 *  - nested `parent.subscription_item_details.proration`
 *  - `type: "invoice_item_details" | "subscription_item_details"` lines that
 *    carry proration in their nested detail object.
 */
export function isProrationLine(line: unknown): boolean {
  const l = line as {
    proration?: boolean | null;
    type?: string | null;
    parent?: {
      subscription_item_details?: { proration?: boolean | null } | null;
      invoice_item_details?: { proration?: boolean | null } | null;
    } | null;
  } | null;
  if (!l) return false;
  if (l.proration === true) return true;
  if (l.parent?.subscription_item_details?.proration === true) return true;
  if (l.parent?.invoice_item_details?.proration === true) return true;
  return false;
}

/**
 * Extract the amount of a proration line. Returns `undefined` when Stripe did
 * not give us a usable amount - callers must NOT treat that as $0.
 */
export function prorationLineAmount(line: unknown): number | undefined {
  const l = line as {
    amount?: number | null;
    parent?: {
      subscription_item_details?: { proration?: boolean | null } | null;
    } | null;
  } | null;
  if (!l) return undefined;
  if (typeof l.amount === "number" && Number.isFinite(l.amount)) return l.amount;
  return undefined;
}

/**
 * Build an authoritative preview from Stripe's invoice preview object.
 * Missing amounts are surfaced as `amountsAuthoritative: false` rather than
 * being silently coerced to zero.
 */
export function summariseInvoicePreview(
  preview: Stripe.Invoice,
  params: {
    prorationDate: number;
    currency: string;
    currentPlan: string | null;
    targetPlan: string;
    currentRecurringCents: number;
    newRecurringCents: number;
    periodStart: number | null;
    periodEnd: number | null;
  },
): QuotationPreview {
  const rawLines = ((preview.lines?.data ?? []) as unknown[]).filter(isProrationLine);

  const prorationLines: Array<{ description: string; amountCents: number; source: string }> = [];
  let amountsAuthoritative = true;
  for (const l of rawLines) {
    const amount = prorationLineAmount(l);
    const line = l as { description?: string | null; type?: string | null };
    if (amount === undefined) {
      amountsAuthoritative = false;
      continue;
    }
    prorationLines.push({
      description: line.description ?? "",
      amountCents: amount,
      source: line.type ?? "proration",
    });
  }

  const unusedCreditCents = prorationLines
    .filter((l) => l.amountCents < 0)
    .reduce((sum, l) => sum + Math.abs(l.amountCents), 0);
  const additionalChargeCents = prorationLines
    .filter((l) => l.amountCents > 0)
    .reduce((sum, l) => sum + l.amountCents, 0);

  const amountDue = (preview as unknown as { amount_due?: number | null }).amount_due;
  if (typeof amountDue !== "number" || !Number.isFinite(amountDue)) amountsAuthoritative = false;

  const { start, end } = { start: params.periodStart, end: params.periodEnd };
  let remainingFraction = 0;
  let remainingDays = 0;
  if (start && end && end > start) {
    const remaining = Math.max(0, end - params.prorationDate);
    remainingFraction = Math.min(1, remaining / (end - start));
    remainingDays = Math.ceil(remaining / 86400);
  }

  return {
    prorationBehavior: "always_invoice",
    prorationDate: params.prorationDate,
    currency: params.currency,
    currentPlan: params.currentPlan,
    targetPlan: params.targetPlan,
    currentRecurringCents: params.currentRecurringCents,
    newRecurringCents: params.newRecurringCents,
    unusedCreditCents,
    additionalChargeCents,
    netProrationCents: additionalChargeCents - unusedCreditCents,
    dueTodayCents: typeof amountDue === "number" ? amountDue : NaN,
    nextInvoiceTotalCents: params.newRecurringCents,
    effectiveImmediately: true,
    periodStart: start,
    periodEnd: end,
    remainingFraction: Math.round(remainingFraction * 1e6) / 1e6,
    remainingDays,
    prorationLines,
    amountsAuthoritative,
  };
}

export interface CreateQuotationParams {
  userId: string;
  stripeCustomerId: string;
  subscription: Stripe.Subscription;
  newPriceId: string;
  newPlan: string;
  currency: string;
  currentPlan: string | null;
  unitAmount: number;
  periodStart: number | null;
  periodEnd: number | null;
  direction: "upgrade" | "downgrade";
  preview: Stripe.Invoice | null;
  /** Server-generated, authoritative proration timestamp. */
  prorationDate?: number;
}

export async function createQuotation(params: CreateQuotationParams): Promise<{
  id: string;
  expiresAt: Date;
  amountDueCents: number;
  preview: QuotationPreview;
  allowanceCalc: Awaited<ReturnType<typeof computeQuotationAllowances>> | null;
  usageSnapshot: { consumed: Record<string, number>; purchased: Record<string, number> };
}> {
  const item = params.subscription.items.data[0];
  const prorationDate =
    typeof params.prorationDate === "number" && Number.isFinite(params.prorationDate)
      ? Math.floor(params.prorationDate)
      : Math.floor(Date.now() / 1000);

  const preview: QuotationPreview = params.preview
    ? summariseInvoicePreview(params.preview, {
        prorationDate,
        currency: params.currency,
        currentPlan: params.currentPlan,
        targetPlan: params.newPlan,
        currentRecurringCents: item?.price?.unit_amount ?? 0,
        newRecurringCents: params.unitAmount,
        periodStart: params.periodStart,
        periodEnd: params.periodEnd,
      })
    : {
        prorationBehavior: "always_invoice",
        prorationDate,
        currency: params.currency,
        currentPlan: params.currentPlan,
        targetPlan: params.newPlan,
        currentRecurringCents: item?.price?.unit_amount ?? 0,
        newRecurringCents: params.unitAmount,
        unusedCreditCents: 0,
        additionalChargeCents: 0,
        netProrationCents: 0,
        dueTodayCents: NaN,
        nextInvoiceTotalCents: params.unitAmount,
        effectiveImmediately: true,
        periodStart: params.periodStart,
        periodEnd: params.periodEnd,
        remainingFraction: 0,
        remainingDays: 0,
        prorationLines: [],
        amountsAuthoritative: false,
      };

  const periodStartDate = params.periodStart ? new Date(params.periodStart * 1000) : null;
  const periodEndDate = params.periodEnd ? new Date(params.periodEnd * 1000) : null;

  const allowanceCalc = periodStartDate && periodEndDate
    ? await computeQuotationAllowances({
        userId: params.userId,
        fromPlan: params.currentPlan ?? "starter",
        toPlan: params.newPlan,
        periodStart: periodStartDate,
        periodEnd: periodEndDate,
        effectiveAt: new Date(prorationDate * 1000),
      })
    : null;

  const usageSnapshot = periodStartDate
    ? await snapshotConsumption(params.userId, periodStartDate)
    : { consumed: {}, purchased: {} };

  const id = `qt_${randomUUID().replace(/-/g, "")}`;
  const expiresAt = new Date(Date.now() + QUOTATION_TTL_MS);
  const amountDueCents = Number.isFinite(preview.dueTodayCents) ? preview.dueTodayCents : 0;

  await db.insert(subscriptionQuotationsTable).values({
    id,
    userId: params.userId,
    stripeCustomerId: params.stripeCustomerId,
    stripeSubscriptionId: params.subscription.id,
    stripeSubscriptionItemId: item?.id ?? "",
    fromPlan: params.currentPlan ?? "starter",
    toPlan: params.newPlan,
    fromPriceId: item?.price?.id ?? "",
    toPriceId: params.newPriceId,
    direction: params.direction,
    periodStart: periodStartDate,
    periodEnd: periodEndDate,
    prorationTimestamp: prorationDate,
    preview: preview as unknown as Record<string, unknown>,
    amountDueCents,
    currency: params.currency,
    usageSnapshot: usageSnapshot as unknown as Record<string, unknown>,
    allowanceCalc: (allowanceCalc ?? null) as unknown as Record<string, unknown> | null,
    expiresAt,
  });

  logger.info(
    { quotationId: id, userId: params.userId, fromPlan: params.currentPlan, toPlan: params.newPlan, amountDueCents, prorationDate },
    "Upgrade quotation generated",
  );

  return { id, expiresAt, amountDueCents, preview, allowanceCalc, usageSnapshot };
}

/** Allowance maths for a quotation (no writes). */
export async function computeQuotationAllowances(params: {
  userId: string;
  fromPlan: string;
  toPlan: string;
  periodStart: Date;
  periodEnd: Date;
  effectiveAt: Date;
}) {
  const fraction = computeRemainingFraction(params.periodStart, params.periodEnd, params.effectiveAt);
  const { previousFull, newFull } = await fullAllowanceMaps(params.fromPlan, params.toPlan);
  const existing = await getPeriodEntitlement(params.userId, params.periodStart);
  return computeProratedAllowances({
    fromPlan: params.fromPlan,
    toPlan: params.toPlan,
    fraction,
    previousFull,
    newFull,
    existing: existing && existing.plan === params.fromPlan ? existing.allowances : null,
  });
}

export async function getQuotation(id: string) {
  const [row] = await db.select().from(subscriptionQuotationsTable).where(eq(subscriptionQuotationsTable.id, id));
  return row ?? null;
}

export async function consumeQuotation(id: string, operationId: string): Promise<boolean> {
  const updated = await db
    .update(subscriptionQuotationsTable)
    .set({ consumedAt: new Date(), consumedByOperationId: operationId })
    .where(and(eq(subscriptionQuotationsTable.id, id), isNull(subscriptionQuotationsTable.consumedAt)))
    .returning({ id: subscriptionQuotationsTable.id });
  return updated.length > 0;
}

export async function supersedeQuotation(id: string, newId: string): Promise<void> {
  await db
    .update(subscriptionQuotationsTable)
    .set({ supersededBy: newId })
    .where(eq(subscriptionQuotationsTable.id, id));
}

export type QuotationValidation =
  | { ok: true }
  | { ok: false; code: "quotation_not_found" | "quotation_forbidden" | "quotation_expired" | "quotation_consumed" | "quotation_superseded"; message: string };

export async function validateQuotation(id: string, userId: string): Promise<QuotationValidation & { row?: Awaited<ReturnType<typeof getQuotation>> }> {
  const row = await getQuotation(id);
  if (!row) return { ok: false, code: "quotation_not_found", message: "That upgrade quotation no longer exists. Please refresh the page and try again." };
  if (row.userId !== userId) {
    return { ok: false, code: "quotation_forbidden", message: "That quotation does not belong to your account." };
  }
  if (row.consumedAt) {
    return { ok: false, code: "quotation_consumed", message: "That quotation has already been used.", row };
  }
  if (row.supersededBy) {
    return { ok: false, code: "quotation_superseded", message: "A newer quotation is available. Please confirm the updated details.", row };
  }
  if (new Date(row.expiresAt).getTime() <= Date.now()) {
    return { ok: false, code: "quotation_expired", message: "That quotation has expired. Please review the refreshed amount and confirm again.", row };
  }
  return { ok: true, row };
}
