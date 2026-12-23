import { describe, it } from "vitest";
import Stripe from "stripe";
import { sql } from "drizzle-orm";
import { db, subscriptionAdjustmentsTable } from "@workspace/db";

const ENABLED = process.env.GF_ACCEPTANCE === "1";
const KEY = process.env.STRIPE_SECRET_KEY ?? "";

describe.skipIf(!ENABLED)("diagnose correlation", () => {
  it("prints every correlation input", async () => {
    const stripe = new Stripe(KEY);
    const rows = await db.select().from(subscriptionAdjustmentsTable)
      .where(sql`${subscriptionAdjustmentsTable.userId} like 'acc\_%'`);
    for (const r of rows) {
      console.log("=== ROW", r.operationId, JSON.stringify({
        user: r.userId, sub: r.stripeSubscriptionId, item: r.stripeSubscriptionItemId,
        from: r.fromPriceId, to: r.toPriceId, billingStart: r.billingPeriodStart,
        amountPreviewed: r.amountPreviewed, currency: r.currency, status: r.status,
        effectiveAt: (r as unknown as { intent?: { effectiveAt?: string } }).intent?.effectiveAt,
        intentKeys: Object.keys((r as unknown as { intent?: object }).intent ?? {}),
      }));
      try {
        const sub = await stripe.subscriptions.retrieve(r.stripeSubscriptionId);
        const it0 = sub.items.data[0] as unknown as Record<string, unknown>;
        console.log("SUB", JSON.stringify({
          latest_invoice: typeof sub.latest_invoice === "string" ? sub.latest_invoice : (sub.latest_invoice as { id?: string })?.id,
          pending_update: (sub as unknown as { pending_update?: unknown }).pending_update ?? null,
          status: sub.status,
          item_price: ((it0?.price as { id?: string })?.id) ?? null,
          cps: it0?.current_period_start, cpe: it0?.current_period_end,
        }));
        const invId = typeof sub.latest_invoice === "string" ? sub.latest_invoice : (sub.latest_invoice as { id?: string })?.id;
        if (!invId) continue;
        const inv = await stripe.invoices.retrieve(invId) as unknown as Record<string, any>;
        console.log("INV", JSON.stringify({
          id: inv.id, reason: inv.billing_reason, paid: inv.amount_paid, currency: inv.currency,
          customer: inv.customer, sub: inv.subscription ?? inv.parent?.subscription_details?.subscription,
          lines: (inv.lines?.data ?? []).map((l: any) => ({
            amount: l.amount, proration: l.proration,
            price: l.price?.id ?? l.price ?? null,
            pricing: l.pricing?.price_details?.price ?? null,
            parentPrice: l.parent?.subscription_item_details?.price ?? null,
            start: l.period?.start, end: l.period?.end,
          })),
        }));
      } catch (e) { console.log("ERR", (e as Error).message); }
    }
  }, 120000);
});
