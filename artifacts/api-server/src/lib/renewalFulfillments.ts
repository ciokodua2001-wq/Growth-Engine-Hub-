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
import { and, eq } from "drizzle-orm";
import { db, subscriptionRenewalFulfillmentsTable } from "@workspace/db";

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
