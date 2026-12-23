/**
 * Regression: withdrawing a scheduled cancellation/downgrade must sync the
 * POST-withdrawal subscription. Syncing the pre-withdrawal object wrote
 * cancelAtPeriodEnd=true back to the account and advanced lastStripeEventAt
 * past the corrective webhook, leaving the account stuck as "cancelling".
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { db, usersTable, videoWalletsTable, videoSecondLogsTable } from "@workspace/db";

const USER = `__withdraw_${randomUUID().slice(0, 8)}__`;
const SUB = `sub_withdraw_${randomUUID().slice(0, 8)}`;
const CUST = `cus_withdraw_${randomUUID().slice(0, 8)}`;
const state = { withdrawn: false, retrieveCalls: 0 };
const epoch = () => Math.floor(Date.now() / 1000);
const subscription = () => ({
  id: SUB,
  object: "subscription",
  status: "active",
  customer: CUST,
  cancel_at_period_end: !state.withdrawn,
  schedule: null,
  current_period_start: epoch(),
  current_period_end: epoch() + 30 * 86400,
  metadata: {},
  items: {
    data: [{
      id: "si_withdraw",
      price: { id: "price_growth", product: { id: "prod_growth", metadata: { plan: "growth" } } },
    }],
  },
});
const fakeStripe = {
  subscriptions: {
    list: vi.fn(async () => ({ data: [subscription()] })),
    retrieve: vi.fn(async () => { state.retrieveCalls += 1; return subscription(); }),
    update: vi.fn(async (_id: string, p: { cancel_at_period_end?: boolean }) => {
      if (p.cancel_at_period_end === false) state.withdrawn = true;
      return subscription();
    }),
  },
  subscriptionSchedules: { release: vi.fn(async () => ({})) },
  prices: { retrieve: vi.fn(async () => ({ id: "price_growth", product: { id: "prod_growth", metadata: { plan: "growth" } } })) },
  products: { retrieve: vi.fn(async () => ({ id: "prod_growth", metadata: { plan: "growth" } })) },
};
vi.mock("../stripeClient.js", () => ({
  getUncachableStripeClient: () => fakeStripe,
  getStripeSync: () => ({ processWebhook: () => Promise.resolve() }),
}));
vi.mock("../lib/supabaseAuth.js", () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  getAuth: (req: any) => ({ userId: req.headers["x-test-user"] ?? null, sessionClaims: {} }),
}));

import stripeRouter from "../routes/stripe.js";
const app = express();
app.use(express.json());
app.use("/api", stripeRouter);

beforeAll(async () => {
  await db.insert(usersTable).values({
    id: USER, email: `${USER}@invalid.test`, plan: "growth", subscriptionStatus: "active",
    stripeCustomerId: CUST, stripeSubscriptionId: SUB, cancelAtPeriodEnd: true,
  }).onConflictDoNothing();
  await db.insert(videoWalletsTable).values({
    userId: USER, plan: "growth", monthlyVideoSeconds: 750, monthlySecondsUsed: 0,
    purchasedVideoSeconds: 0, totalPurchasedSeconds: 0, totalRenderedSeconds: 0,
  }).onConflictDoNothing();
});
beforeEach(() => { state.withdrawn = false; state.retrieveCalls = 0; });
afterAll(async () => {
  await db.delete(videoSecondLogsTable).where(eq(videoSecondLogsTable.userId, USER));
  await db.delete(videoWalletsTable).where(eq(videoWalletsTable.userId, USER));
  await db.delete(usersTable).where(eq(usersTable.id, USER));
});

describe("withdraw-pending sync", () => {
  it("clears cancelAtPeriodEnd using the post-withdrawal subscription state", async () => {
    const res = await request(app).post("/api/stripe/subscription/withdraw-pending")
      .set("x-test-user", USER).send({});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, withdrawn: true, plan: "growth" });
    expect(state.withdrawn).toBe(true);
    // Pre-withdraw retrieve (inside withdrawScheduledChange) + post-withdraw one.
    expect(state.retrieveCalls).toBeGreaterThanOrEqual(2);
    const [user] = await db.select().from(usersTable).where(eq(usersTable.id, USER));
    expect(user.cancelAtPeriodEnd).toBe(false);
    expect(user.plan).toBe("growth");
    expect(user.subscriptionStatus).toBe("active");
  });
});
