/**
 * Isolated integration test of the ACTUAL HTTP webhook handler.
 * Failure injection happens only here, by mocking the renewal module inside
 * this test process - no remotely reachable switch, no infrastructure outage.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import request from "supertest";
import crypto from "node:crypto";
import { eq } from "drizzle-orm";
import { db, usersTable } from "@workspace/db";

const SECRET = process.env.STRIPE_WEBHOOK_SECRET ?? "";
const CUS = `cus_whr_${crypto.randomUUID().slice(0, 8)}`;
const SUB = `sub_whr_${crypto.randomUUID().slice(0, 8)}`;
const USER = `__whr_${crypto.randomUUID().slice(0, 8)}__`;

vi.mock("../lib/renewalFulfillments.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/renewalFulfillments.js")>();
  return {
    ...actual,
    // simulate the database being unavailable before the durable intent exists
    fulfilRenewal: async () => ({ fulfilled: false, error: "simulated_db_outage" }),
    renewalIntentExists: async () => false,
  };
});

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

describe.skipIf(!SECRET)("webhook HTTP retry propagation", () => {
  let app: typeof import("../app.js").default;
  beforeAll(async () => {
    app = (await import("../app.js")).default;
    await db.delete(usersTable).where(eq(usersTable.id, USER));
    await db.insert(usersTable).values({
      id: USER, email: `${USER}@invalid.test`, plan: "growth", subscriptionStatus: "active",
      stripeCustomerId: CUS, stripeSubscriptionId: SUB,
    });
  });
  afterAll(async () => {
    await db.delete(usersTable).where(eq(usersTable.id, USER));
  });

  it("returns a RETRYABLE 503 when the obligation cannot be persisted", async () => {
    const payload = invoiceEvent();
    const res = await request(app).post("/api/stripe/webhook")
      .set("Content-Type", "application/json")
      .set("Stripe-Signature", sign(payload))
      .send(payload);
    expect(res.status).toBe(503);
  });

  it("keeps 400 for an invalid signature", async () => {
    const payload = invoiceEvent();
    const res = await request(app).post("/api/stripe/webhook")
      .set("Content-Type", "application/json")
      .set("Stripe-Signature", "t=1,v1=deadbeef")
      .send(payload);
    expect(res.status).toBe(400);
  });
});
