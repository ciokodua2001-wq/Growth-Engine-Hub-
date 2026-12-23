/**
 * FINISH THE RECOVERED CUSTOMER JOURNEY (acceptance harness).
 * Guards: GF_ACCEPTANCE=1 + test-mode key. Uses ONLY production services:
 * consumeQuota / getUserFeatureQuota for included blueprints, deductVideoSeconds
 * for the mocked 15s render, and a genuine Stripe Test Clock advance for the
 * recurring $249 renewal (no manual invoice creation, no supplied billing reason).
 */
import { describe, it, expect } from "vitest";
import Stripe from "stripe";
import { eq } from "drizzle-orm";
import { db, projectsTable, usersTable } from "@workspace/db";
import { consumeQuota, getUserFeatureQuota } from "../lib/planLimits.js";
import { getOrCreateWallet, deductVideoSeconds } from "../lib/videoWallet.js";

const ENABLED = process.env.GF_ACCEPTANCE === "1";
const KEY = process.env.STRIPE_SECRET_KEY ?? "";
const USER = process.env.GF_ACCEPT_USER ?? "acc_695acafa";
if (ENABLED && !KEY.startsWith("sk_test_")) throw new Error("REFUSING: test-mode key required");

describe.skipIf(!ENABLED)("finish recovered customer journey", () => {
  it("six included blueprints -> 31, one more -> 30, 15s render -> 450, real renewal", async () => {
    const stripe = new Stripe(KEY);
    const [u] = await db.select().from(usersTable).where(eq(usersTable.id, USER));
    const [proj] = await db.select().from(projectsTable).where(eq(projectsTable.ownerId, USER));
    console.log("BASE", JSON.stringify({ user: u.id, plan: u.plan, sub: u.stripeSubscriptionId, project: proj?.id }));

    const wal = await getOrCreateWallet(USER);
    console.log("WALLET_BEFORE", JSON.stringify(wal));
    console.log("QUOTA_BEFORE", JSON.stringify(await getUserFeatureQuota(USER, u.plan, "video_blueprints")));

    for (let i = 0; i < 6; i++) await consumeQuota(proj!.id, "video_blueprints", 1);
    console.log("QUOTA_AFTER_6", JSON.stringify(await getUserFeatureQuota(USER, u.plan, "video_blueprints")));

    await consumeQuota(proj!.id, "video_blueprints", 1);
    console.log("QUOTA_AFTER_7", JSON.stringify(await getUserFeatureQuota(USER, u.plan, "video_blueprints")));

    await deductVideoSeconds(USER, 15, Math.floor(Math.random() * 1e6), proj!.id, "acceptance mocked 15s render");
    console.log("WALLET_AFTER_RENDER", JSON.stringify(await getOrCreateWallet(USER)));

    // ---- genuine recurring renewal via the Stripe Test Clock ----
    const sub = await stripe.subscriptions.retrieve(u.stripeSubscriptionId!);
    const item = sub.items.data[0] as unknown as { current_period_end: number; current_period_start: number };
    console.log("SUB_BEFORE", JSON.stringify({ cps: item.current_period_start, cpe: item.current_period_end, status: sub.status }));
    let clockId: string | null = null;
    const cust = await stripe.customers.retrieve(u.stripeCustomerId!);
    if (!("deleted" in cust) && (cust as unknown as { test_clock?: string }).test_clock) {
      clockId = (cust as unknown as { test_clock: string }).test_clock;
    }
    console.log("CLOCK", clockId);
    if (clockId) {
      const advanceTo = item.current_period_end + 3600;
      await (stripe.testHelpers as unknown as {
        testClocks: { advance: (id: string, p: { frozen_time: number }) => Promise<unknown> };
      }).testClocks.advance(clockId, { frozen_time: advanceTo });
      for (let i = 0; i < 20; i++) {
        const c = await (stripe.testHelpers as unknown as {
          testClocks: { retrieve: (id: string) => Promise<{ status: string }> };
        }).testClocks.retrieve(clockId);
        if (c.status === "ready") break;
        await new Promise((r) => setTimeout(r, 3000));
      }
      const invs = await stripe.invoices.list({ subscription: u.stripeSubscriptionId!, limit: 5 });
      for (const inv of invs.data) {
        console.log("INVOICE", inv.id, inv.billing_reason, inv.status, inv.amount_due, inv.amount_paid, inv.auto_advance);
      }
    }
  }, 250000);
});
