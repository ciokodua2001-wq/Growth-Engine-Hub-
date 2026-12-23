import { describe, it, expect, vi, beforeAll } from "vitest";
import request from "supertest";
import crypto from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { db, pool, usersTable, subscriptionRenewalFulfillmentsTable as renewals, videoWalletsTable, videoSecondLogsTable, videosTable, projectsTable, planUsageTable } from "@workspace/db";

const SECRET = "whsec_local_webhook_recovery_fixture";
import { deductVideoSeconds } from "../lib/videoWallet.js";
import { consumeQuota } from "../lib/planLimits.js";
import { getMonthlySecondsByPlan } from "../lib/videoConfig.js";
vi.mock("../stripeClient.js", async () => {
  const { default: Stripe } = await import("stripe");
  const stripe = new Stripe("sk_test_local_fixture_no_network");
  return {
    getStripeSync: async () => ({ processWebhook: (payload: Buffer, signature: string) =>
      stripe.webhooks.constructEvent(payload, signature, SECRET) }),
    getUncachableStripeClient: () => ({
      webhooks: stripe.webhooks,
      invoices: { retrieve: async () => ({ status: "paid", metadata: {}, billing_reason: "subscription_cycle" }) },
      subscriptions: { retrieve: async () => ({ status: "active", items: { data: [{ price: {
        id: "price_fixture", product: { id: "prod_fixture", metadata: { plan: "growth" } },
      } }] } }) },
    }),
  };
});
vi.mock("../routes/index.js", async () => ({ default: (await import("express")).default.Router() }));
vi.mock("../lib/betterAuth.js", () => ({ auth: { handler: () => new Response(null, { status: 404 }) } }));
const CUS = `cus_whr_${crypto.randomUUID().slice(0, 8)}`;
const SUB = `sub_whr_${crypto.randomUUID().slice(0, 8)}`;
const USER = `__whr_${crypto.randomUUID().slice(0, 8)}__`;

const invoiceEvent = () =>
  JSON.stringify({
    id: `evt_${Date.now()}`, object: "event", type: "invoice.paid", api_version: "2024-06-20",
    created: Math.floor(Date.now() / 1000), livemode: false,
    data: { object: {
      id: `in_whr_${Date.now()}`, object: "invoice", customer: CUS, subscription: SUB,
      billing_reason: "subscription_cycle", status: "paid", paid: true,
      amount_paid: 24900, amount_due: 24900, currency: "usd",
      lines: { data: [{ amount: 24900, proration: false, price: { id: "price_growth" },
        period: { start: 1800000000, end: 1802592000 } }] },
    } },
  });

const sign = (payload: string) => {
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac("sha256", SECRET).update(`${t}.${payload}`).digest("hex");
  return `t=${t},v1=${v1}`;
};

describe("signed renewal with genuine database accounting", () => {
  const constraint = `reject_${crypto.randomUUID().replaceAll("-", "")}`;
  const dropFault = () => db.execute(sql`ALTER TABLE ${renewals} DROP CONSTRAINT IF EXISTS ${sql.identifier(constraint)}`);
  beforeAll(async () => {
    const result = await pool.query("select current_database() as name");
    if (result.rows[0].name !== "growthforge_test") throw new Error("Requires isolated growthforge_test");
  });

  it("returns 503 before persistence and applies signed redelivery exactly once", async () => {
    const app = (await import("../app.js")).default;
    const send = (payload: string) => request(app).post("/api/stripe/webhook")
      .set("Content-Type", "application/json").set("Stripe-Signature", sign(payload)).send(payload);
    const getWallet = async () => (await db.select().from(videoWalletsTable).where(eq(videoWalletsTable.userId, USER)))[0];
    const getMarkers = () => db.select().from(renewals).where(eq(renewals.userId, USER));
    const monthly = await getMonthlySecondsByPlan("growth");
    expect(monthly).toBe(750);
    try {
      await db.insert(usersTable).values({ id: USER, email: `${USER}@invalid.test`, plan: "growth", subscriptionStatus: "active", stripeCustomerId: CUS, stripeSubscriptionId: SUB });
      const [project] = await db.insert(projectsTable).values({ ownerId: USER, name: "Renewal fixture", plan: "growth" }).returning();
      const [video] = await db.insert(videosTable).values({ projectId: project!.id, title: "Fixture render", type: "commercial" }).returning();
      await db.insert(videoWalletsTable).values({ userId: USER, plan: "growth", monthlyVideoSeconds: monthly, monthlySecondsUsed: 600,
        purchasedVideoSeconds: 120, purchasedBlueprints: 8, billingPeriodStart: new Date("2026-12-15T08:00:00Z") });
      await db.execute(sql`ALTER TABLE ${renewals} ADD CONSTRAINT ${sql.identifier(constraint)} CHECK (user_id <> ${sql.raw(`'${USER}'`)}) NOT VALID`);
      const payload = invoiceEvent();
      await send(payload).expect(503);
      expect(await getMarkers()).toHaveLength(0);
      expect(await getWallet()).toMatchObject({ monthlySecondsUsed: 600, purchasedVideoSeconds: 120, purchasedBlueprints: 8 });
      await dropFault();

      await send(payload).expect(200);
      expect(await getMarkers()).toMatchObject([{ status: "fulfilled" }]);
      expect(await getWallet()).toMatchObject({ monthlyVideoSeconds: 750, monthlySecondsUsed: 0, purchasedVideoSeconds: 120, purchasedBlueprints: 8 });
      await deductVideoSeconds(USER, 15, video!.id, project!.id, "Post-renewal fixture consumption");
      expect(await consumeQuota(project!.id, "video_blueprints", 1)).toMatchObject({ allowed: true });
      await send(payload).expect(200);
      await send(JSON.stringify({ ...JSON.parse(payload), id: `evt_duplicate_${crypto.randomUUID()}` })).expect(200);
      expect(await getMarkers()).toMatchObject([{ status: "fulfilled", stripeInvoiceId: JSON.parse(payload).data.object.id }]);
      expect(await getWallet()).toMatchObject({ monthlyVideoSeconds: 750, monthlySecondsUsed: 15, purchasedVideoSeconds: 120, purchasedBlueprints: 8 });
      const usage = await db.select().from(planUsageTable).where(and(eq(planUsageTable.userId, USER), eq(planUsageTable.feature, "video_blueprints")));
      expect(usage).toMatchObject([{ count: 1, periodStart: new Date(1800000000 * 1000) }]);
      const resets = await db.select().from(videoSecondLogsTable).where(and(eq(videoSecondLogsTable.userId, USER), eq(videoSecondLogsTable.type, "monthly_reset")));
      expect(resets).toHaveLength(1);
    } finally {
      await dropFault();
      await db.delete(renewals).where(eq(renewals.userId, USER));
      await db.delete(projectsTable).where(eq(projectsTable.ownerId, USER));
      await db.delete(usersTable).where(eq(usersTable.id, USER));
    }
  });
});
