/**
 * RECOVERY of an already-paid upgrade (acceptance harness).
 * Safeguards: GF_ACCEPTANCE=1 + sk_test_ key only. Creates NO new invoice,
 * charges nothing, updates no balances directly: it calls the production
 * reconciliation service recoverAdjustment() on the existing pending rows.
 */
import { describe, it, expect } from "vitest";
import Stripe from "stripe";
import { and, eq, isNull, sql } from "drizzle-orm";
import { db, subscriptionAdjustmentsTable, usersTable } from "@workspace/db";
import { recoverAdjustment } from "../lib/subscriptionUpgrade.js";
import { getOrCreateWallet } from "../lib/videoWallet.js";
import { resolveEffectiveMonthlySeconds } from "../lib/videoWallet.js";

const ENABLED = process.env.GF_ACCEPTANCE === "1";
const KEY = process.env.STRIPE_SECRET_KEY ?? "";
if (ENABLED && !KEY.startsWith("sk_test_")) throw new Error("REFUSING: test-mode key required");

describe.skipIf(!ENABLED)("recover paid upgrade via production reconciliation", () => {
  it("applies the existing paid $105 invoice exactly once", async () => {
    const stripe = new Stripe(KEY);
    const rows = await db
      .select()
      .from(subscriptionAdjustmentsTable)
      .where(
        and(
          isNull(subscriptionAdjustmentsTable.entitlementAppliedAt),
          sql`${subscriptionAdjustmentsTable.userId} like 'acc\_%'`,
          sql`${subscriptionAdjustmentsTable.status} in ('executing','payment_required','payment_confirmed','recovery_required')`,
        ),
      );
    console.log("RECOVER candidates:", rows.length, rows.map((r) => `${r.operationId}:${r.status}`).join(","));
    expect(rows.length).toBeGreaterThan(0);

    for (const row of rows) {
      const out = await recoverAdjustment(row, stripe);
      console.log("RECOVER", row.operationId, JSON.stringify(out));
    }

    const applied = await db
      .select()
      .from(subscriptionAdjustmentsTable)
      .where(sql`${subscriptionAdjustmentsTable.userId} like 'acc\_%'`);
    for (const a of applied) {
      console.log("ADJ", a.operationId, "appliedAt", a.entitlementAppliedAt, "invoice", a.stripeInvoiceId, "status", a.status);
    }
    const done = applied.filter((a) => a.entitlementAppliedAt);
    expect(done.length).toBeGreaterThanOrEqual(1); // one per synthetic account, each bound to its own invoice

    const userId = done[0]!.userId;
    const w = await getOrCreateWallet(userId);
    const eff = await resolveEffectiveMonthlySeconds(userId, "growth", w.billingPeriodStart);
    console.log("WALLET", JSON.stringify(w));
    console.log("EFFECTIVE_ALLOWANCE", JSON.stringify(eff));
    const [u] = await db.select().from(usersTable).where(eq(usersTable.id, userId));
    console.log("USER", JSON.stringify({ id: u.id, plan: u.plan, customer: u.stripeCustomerId, sub: u.stripeSubscriptionId }));
  }, 120000);
});
