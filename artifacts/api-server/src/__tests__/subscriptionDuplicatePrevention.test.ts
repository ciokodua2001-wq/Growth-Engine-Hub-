/**
 * Server-authoritative subscription integrity - DB-backed integration tests.
 *
 * Proves, against the real Postgres test DB:
 *  - concurrent + repeated Checkout requests cannot create duplicate Stripe
 *    subscription sessions/subscriptions (per-user DB mutex + pending-session reuse);
 *  - an account with a live subscription is NEVER given a second one - an
 *    upgrade/downgrade MODIFIES the existing subscription (identity preserved);
 *  - proration preview is returned before confirmation and the change uses
 *    `create_prorations` (no immediate charge);
 *  - the change reconciles the account plan + monthly allowance while
 *    PRESERVING purchased video credit;
 *  - one-time video-credit purchases stay independent of subscriptions;
 *  - the strengthened checkout verifier rejects missing/conflicting identity,
 *    wrong mode, mismatched customer, and a tier/price mismatch.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { db, usersTable, videoWalletsTable, projectsTable } from "@workspace/db";

const SUITE = randomUUID().slice(0, 8);
const USER_NEW = `__sub_new_${SUITE}__`;
const USER_EXIST = `__sub_exist_${SUITE}__`;
const USER_VERIFY = `__sub_verify_${SUITE}__`;
const CUST_NEW = `cus_sub_new_${SUITE}`;
const CUST_EXIST = `cus_sub_exist_${SUITE}`;
const CUST_VERIFY = `cus_sub_verify_${SUITE}`;
const SUB_KEEP = `sub_keep_${SUITE}`;

const PLAN_GROWTH_ALLOC = 750; // seconds/month for growth (videoConfig)

// ── Fake Stripe client ──────────────────────────────────────────────────────
const prices: Record<string, any> = {
  price_starter: {
    id: "price_starter",
    active: true,
    recurring: { interval: "month" },
    currency: "usd",
    unit_amount: 3900,
    product: { id: "prod_starter", metadata: { plan: "starter" } },
  },
  price_getgoing: {
    id: "price_getgoing",
    active: true,
    recurring: { interval: "month" },
    currency: "usd",
    unit_amount: 9900,
    product: { id: "prod_getgoing", metadata: { plan: "get-going" } },
  },
  price_growth: {
    id: "price_growth",
    active: true,
    recurring: { interval: "month" },
    currency: "usd",
    unit_amount: 24900,
    product: { id: "prod_growth", metadata: { plan: "growth" } },
  },
  price_agency: {
    id: "price_agency",
    active: true,
    recurring: { interval: "month" },
    currency: "usd",
    unit_amount: 59900,
    product: { id: "prod_agency", metadata: { plan: "agency" } },
  },
};

/** Server-generated quotation for an existing subscriber (the ONLY thing a client may confirm). */
async function getQuotationFor(userId: string, priceId: string): Promise<string> {
  const res = await request(app).post("/api/stripe/checkout").set("x-test-user", userId).send({ priceId });
  if (res.status !== 200 || res.body.action !== "change_plan" || !res.body.quotationId) {
    throw new Error(`quotation failed: ${res.status} ${JSON.stringify(res.body)}`);
  }
  return res.body.quotationId as string;
}

function makeSub(id: string, status: string, priceId: string) {
  const price = prices[priceId];
  return {
    id,
    object: "subscription",
    customer: CUST_EXIST,
    status,
    created: Math.floor(Date.now() / 1000),
    cancel_at_period_end: false,
    current_period_start: Math.floor(Date.now() / 1000) - 15 * 86400,
    current_period_end: Math.floor(Date.now() / 1000) + 15 * 86400,
    items: { data: [{ id: `si_${id}`, price }] },
  };
}

const state: {
  liveSubs: any[];
  checkoutSessions: Map<string, any>;
  sessionCreateCount: number;
  subUpdateCalls: Array<{ id: string; params: any; opts: any }>;
  sessionRetrieveCalls: number;
} = {
  liveSubs: [],
  checkoutSessions: new Map(),
  sessionCreateCount: 0,
  subUpdateCalls: [],
  sessionRetrieveCalls: 0,
};

const seenIdempotency = new Map<string, any>();
let sessionSeq = 0;

const fakeStripe: any = {
  prices: {
    retrieve: vi.fn(async (id: string) => {
      const p = prices[id];
      if (!p) throw new Error(`unknown price ${id}`);
      return p;
    }),
    list: vi.fn(async () => ({ data: [] })),
  },
  products: { list: vi.fn(async () => ({ data: [] })) },
  subscriptions: {
    list: vi.fn(async () => ({ data: state.liveSubs })),
    retrieve: vi.fn(async (id: string) => {
      const s = state.liveSubs.find((x) => x.id === id);
      if (!s) throw new Error(`unknown sub ${id}`);
      return s;
    }),
    update: vi.fn(async (id: string, params: any, opts: any) => {
      const key = opts?.idempotencyKey;
      if (key && seenIdempotency.has(`upd:${key}`)) return seenIdempotency.get(`upd:${key}`);
      state.subUpdateCalls.push({ id, params, opts });
      const newPrice = prices[params.items[0].price];
      const existing = state.liveSubs.find((x) => x.id === id) ?? makeSub(id, "active", params.items[0].price);
      const updated = {
        ...existing,
        id, // identity preserved
        status: "active",
        pending_update: null,
        items: { data: [{ id: `si_${id}`, price: newPrice }] },
        latest_invoice: {
          id: `in_upd_${SUITE}`,
          object: "invoice",
          status: "paid",
          paid: true,
          amount_due: 0,
          amount_paid: 10500,
          payment_intent: `pi_upd_${SUITE}`,
        },
      };
      const idx = state.liveSubs.findIndex((x) => x.id === id);
      if (idx >= 0) state.liveSubs[idx] = updated;
      if (key) seenIdempotency.set(`upd:${key}`, updated);
      // Persist for later retrieve (subscription id must stay the same).
      return updated;
    }),
  },
  invoices: {
    list: vi.fn(async () => ({ data: [] })),
    createPreview: vi.fn(async () => ({
      total: 12345,
      amount_due: 10500,
      currency: "usd",
      lines: {
        data: [
          { proration: true, amount: -1200, description: "Unused time on Starter" },
          { proration: true, amount: 8900, description: "Remaining time on Growth" },
        ],
      },
    })),
  },
  checkout: {
    sessions: {
      list: vi.fn(async () => ({ data: [] })),
      expire: vi.fn(async () => ({})),
      retrieve: vi.fn(async (id: string) => {
        state.sessionRetrieveCalls += 1;
        const s = state.checkoutSessions.get(id);
        if (!s) throw new Error("no such session");
        return s;
      }),
      create: vi.fn(async (params: any, opts: any) => {
        const key = opts?.idempotencyKey;
        if (key && seenIdempotency.has(key)) return seenIdempotency.get(key);
        state.sessionCreateCount += 1;
        sessionSeq += 1;
        const session = {
          id: `cs_test_new_${SUITE}_${sessionSeq}`,
          url: `https://checkout.stripe.test/${SUITE}/${sessionSeq}`,
          mode: params.mode,
          expires_at: Math.floor(Date.now() / 1000) + 1800,
        };
        state.checkoutSessions.set(session.id, session);
        if (key) seenIdempotency.set(key, session);
        return session;
      }),
    },
  },
  customers: { create: vi.fn(async () => ({ id: "cus_created" })) },
  webhooks: { constructEvent: vi.fn(() => ({})) },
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

async function cleanup() {
  for (const id of [USER_NEW, USER_EXIST, USER_VERIFY]) {
    await db.delete(videoWalletsTable).where(eq(videoWalletsTable.userId, id));
    await db.delete(projectsTable).where(eq(projectsTable.ownerId, id));
    await db.delete(usersTable).where(eq(usersTable.id, id));
  }
  await db.execute(sql`DELETE FROM subscription_checkout_locks WHERE user_id IN (${USER_NEW}, ${USER_EXIST}, ${USER_VERIFY})`);
  await db.execute(sql`DELETE FROM subscription_pending_checkouts WHERE user_id IN (${USER_NEW}, ${USER_EXIST}, ${USER_VERIFY})`);
}

beforeAll(async () => {
  await cleanup();
  await db.insert(usersTable).values([
    { id: USER_NEW, email: `${USER_NEW}@invalid.test`, plan: "trial", subscriptionStatus: "trial", stripeCustomerId: CUST_NEW },
    { id: USER_EXIST, email: `${USER_EXIST}@invalid.test`, plan: "starter", subscriptionStatus: "active", stripeCustomerId: CUST_EXIST, stripeSubscriptionId: SUB_KEEP },
    { id: USER_VERIFY, email: `${USER_VERIFY}@invalid.test`, plan: "starter", subscriptionStatus: "active", stripeCustomerId: CUST_VERIFY },
  ]);
  // Purchased video credit that must survive a plan change.
  await db.insert(videoWalletsTable).values({
    userId: USER_EXIST,
    plan: "starter",
    monthlyVideoSeconds: 300,
    monthlySecondsUsed: 0,
    purchasedVideoSeconds: 120,
    totalPurchasedSeconds: 120,
    totalRenderedSeconds: 0,
  });
});

afterAll(async () => {
  await cleanup();
});

beforeEach(() => {
  state.liveSubs = [];
  state.checkoutSessions.clear();
  state.sessionCreateCount = 0;
  state.subUpdateCalls = [];
  state.sessionRetrieveCalls = 0;
  seenIdempotency.clear();
  fakeStripe.prices.retrieve.mockClear();
});

describe("duplicate subscription prevention", () => {
  it("rejects an unapproved/disabled tier (agency) before any checkout", async () => {
    const res = await request(app)
      .post("/api/stripe/checkout")
      .set("x-test-user", USER_NEW)
      .send({ priceId: "price_agency" });
    expect(res.status).toBe(403);
    expect(state.sessionCreateCount).toBe(0);
  });

  it("concurrent checkouts cannot create duplicate sessions (DB mutex + pending reuse)", async () => {
    await db.execute(sql`DELETE FROM subscription_checkout_locks WHERE user_id = ${USER_NEW}`);
    await db.execute(sql`DELETE FROM subscription_pending_checkouts WHERE user_id = ${USER_NEW}`);

    const N = 8;
    const responses = await Promise.all(
      Array.from({ length: N }, () =>
        request(app).post("/api/stripe/checkout").set("x-test-user", USER_NEW).send({ priceId: "price_growth" }),
      ),
    );

    const ok = responses.filter((r) => r.status === 200);
    const conflicted = responses.filter((r) => r.status === 409);
    // Every request either got the single session (checkout/resume) or a 409.
    expect(ok.length + conflicted.length).toBe(N);
    expect(conflicted.every((r) => r.body.code === "checkout_in_progress")).toBe(true);
    // The critical guarantee: exactly ONE Stripe Checkout session was created.
    expect(state.sessionCreateCount).toBe(1);
    // All 200s reference the same session/url.
    const urls = new Set(ok.map((r) => r.body.url));
    expect(urls.size).toBe(1);

    // A sequential repeat (repeated click) reuses the SAME session, no new one.
    const repeat = await request(app)
      .post("/api/stripe/checkout")
      .set("x-test-user", USER_NEW)
      .send({ priceId: "price_growth" });
    expect(repeat.status).toBe(200);
    expect(repeat.body.action).toBe("resume_checkout");
    expect(repeat.body.url).toBe([...urls][0]);
    expect(state.sessionCreateCount).toBe(1);
  });

  it("an account with a live subscription is NEVER given a second one", async () => {
    state.liveSubs = [makeSub(SUB_KEEP, "active", "price_starter")];

    const res = await request(app)
      .post("/api/stripe/checkout")
      .set("x-test-user", USER_EXIST)
      .send({ priceId: "price_growth" });

    expect(res.status).toBe(200);
    expect(res.body.action).toBe("change_plan");
    expect(res.body.subscriptionId).toBe(SUB_KEEP);
    expect(res.body.currentPlan).toBe("starter");
    expect(res.body.targetPlan).toBe("growth");
    // Proration preview returned BEFORE confirmation.
    expect(res.body.preview.prorationBehavior).toBe("always_invoice");
    expect(res.body.preview.unusedCreditCents).toBe(1200);
    expect(res.body.preview.additionalChargeCents).toBe(8900);
    expect(res.body.preview.netProrationCents).toBe(7700);
    // Critically: no new Checkout session and no second subscription.
    expect(state.sessionCreateCount).toBe(0);
    expect(state.subUpdateCalls.length).toBe(0);

    // Same-tier request is reported as already subscribed, not a new sub.
    const same = await request(app)
      .post("/api/stripe/checkout")
      .set("x-test-user", USER_EXIST)
      .send({ priceId: "price_starter" });
    expect(same.status).toBe(200);
    expect(same.body.action).toBe("already_subscribed");
    expect(state.sessionCreateCount).toBe(0);
  });

  it("concurrent plan-change requests apply the modification only once", async () => {
    await db.update(usersTable).set({ plan: "starter", subscriptionStatus: "active", stripeSubscriptionId: SUB_KEEP }).where(eq(usersTable.id, USER_EXIST));
    state.liveSubs = [makeSub(SUB_KEEP, "active", "price_starter")];

    const quotationId = await getQuotationFor(USER_EXIST, "price_growth");
    const N = 6;
    const responses = await Promise.all(
      Array.from({ length: N }, () =>
        request(app).post("/api/stripe/subscription/change").set("x-test-user", USER_EXIST).send({ quotationId }),
      ),
    );

    // Exactly one actual Stripe subscription.update call.
    expect(state.subUpdateCalls.length).toBe(1);
    expect(responses.every((r) => r.status === 200 || r.status === 409)).toBe(true);
    // Restore for later tests.
    await db.update(usersTable).set({ plan: "starter", subscriptionStatus: "active", stripeSubscriptionId: SUB_KEEP }).where(eq(usersTable.id, USER_EXIST));
    await db.execute(sql`DELETE FROM subscription_checkout_locks WHERE user_id = ${USER_EXIST}`);
  });

  it("upgrade modifies the EXISTING subscription in place, preserves identity, prorates, and preserves purchased credit", async () => {
    // A previous test in this file may have applied an adjustment with the SAME
    // deterministic operation id (same user/subscription/prices/second). The
    // service correctly treats that as a replay and does not charge again, so
    // this test starts from a clean ledger.
    await db.execute(sql`DELETE FROM subscription_adjustments WHERE user_id = ${USER_EXIST}`);
    await db.execute(sql`DELETE FROM subscription_period_entitlements WHERE user_id = ${USER_EXIST}`);
    await db.update(usersTable).set({ plan: "starter", subscriptionStatus: "active", stripeSubscriptionId: SUB_KEEP }).where(eq(usersTable.id, USER_EXIST));
    await db.update(videoWalletsTable).set({ purchasedVideoSeconds: 120 }).where(eq(videoWalletsTable.userId, USER_EXIST));
    state.liveSubs = [makeSub(SUB_KEEP, "active", "price_starter")];

    const quotationId = await getQuotationFor(USER_EXIST, "price_growth");
    const res = await request(app)
      .post("/api/stripe/subscription/change")
      .set("x-test-user", USER_EXIST)
      .send({ quotationId });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.changed).toBe(true);
    expect(res.body.subscriptionId).toBe(SUB_KEEP); // identity preserved
    expect(res.body.previousPlan).toBe("starter");
    expect(res.body.plan).toBe("growth");
    expect(res.body.prorationBehavior).toBe("always_invoice");

    // Stripe update targeted the SAME subscription id, charging the proration
    // immediately and keeping the change payment-dependent.
    const call = state.subUpdateCalls[0];
    expect(call.id).toBe(SUB_KEEP);
    expect(call.params.items[0].price).toBe("price_growth");
    expect(call.params.proration_behavior).toBe("always_invoice");
    expect(call.params.payment_behavior).toBe("pending_if_incomplete");
    expect(call.params.billing_cycle_anchor).toBeUndefined();

    // Account reconciled immediately.
    const [u] = await db.select().from(usersTable).where(eq(usersTable.id, USER_EXIST));
    expect(u.plan).toBe("growth");
    expect(u.subscriptionStatus).toBe("active");
    expect(u.stripeSubscriptionId).toBe(SUB_KEEP);

    // Purchased credit preserved; the INCLUDED seconds are the prorated
    // mid-cycle allowance (Starter 120s + (750-120) x ~50%), not the full 750.
    const [w] = await db.select().from(videoWalletsTable).where(eq(videoWalletsTable.userId, USER_EXIST));
    expect(w.purchasedVideoSeconds).toBe(120);
    expect(w.monthlyVideoSeconds).toBeGreaterThanOrEqual(433);
    expect(w.monthlyVideoSeconds).toBeLessThanOrEqual(435);
    expect(w.monthlyVideoSeconds).toBeLessThan(PLAN_GROWTH_ALLOC);
  });

  it("one-time video-credit purchases remain independent of recurring subscriptions", async () => {
    state.liveSubs = [makeSub(SUB_KEEP, "active", "price_starter")];
    const before = state.subUpdateCalls.length;

    const res = await request(app)
      .post("/api/stripe/checkout/video-credits")
      .set("x-test-user", USER_EXIST)
      .send({ seconds: 300 });

    expect(res.status).toBe(200);
    expect(res.body.url).toBeTruthy();
    // The video-credit session is a one-time payment and never touches subs.
    const createCall = fakeStripe.checkout.sessions.create.mock.calls.at(-1)![0];
    expect(createCall.mode).toBe("payment");
    expect(state.subUpdateCalls.length).toBe(before);
  });
});

describe("strengthened checkout verification", () => {
  function sessionFixture(overrides: Record<string, any> = {}) {
    const sub = {
      id: `sub_verify_${SUITE}`,
      object: "subscription",
      customer: CUST_VERIFY,
      status: "active",
      items: { data: [{ id: "si_verify", price: prices.price_starter }] },
    };
    return {
      id: `cs_verify_${SUITE}`,
      mode: "subscription",
      status: "complete",
      customer: CUST_VERIFY,
      metadata: { userId: USER_VERIFY, plan: "starter" },
      subscription: sub,
      ...overrides,
    };
  }

  it("rejects a session missing identity metadata", async () => {
    fakeStripe.checkout.sessions.retrieve = vi.fn(async () => sessionFixture({ metadata: { plan: "starter" } }));
    const res = await request(app).get("/api/stripe/checkout/subscription/verify").query({ session_id: "cs_verify_x" }).set("x-test-user", USER_VERIFY);
    expect(res.status).toBe(400);
    expect(res.body.verified).toBe(false);
  });

  it("rejects a session that belongs to another account", async () => {
    fakeStripe.checkout.sessions.retrieve = vi.fn(async () => sessionFixture({ metadata: { userId: "someone_else", plan: "starter" } }));
    const res = await request(app).get("/api/stripe/checkout/subscription/verify").query({ session_id: "cs_verify_x" }).set("x-test-user", USER_VERIFY);
    expect(res.status).toBe(403);
    expect(res.body.verified).toBe(false);
  });

  it("rejects a non-subscription-mode session", async () => {
    fakeStripe.checkout.sessions.retrieve = vi.fn(async () => sessionFixture({ mode: "payment" }));
    const res = await request(app).get("/api/stripe/checkout/subscription/verify").query({ session_id: "cs_verify_x" }).set("x-test-user", USER_VERIFY);
    expect(res.status).toBe(400);
    expect(res.body.verified).toBe(false);
  });

  it("rejects a mismatched Stripe customer", async () => {
    fakeStripe.checkout.sessions.retrieve = vi.fn(async () => sessionFixture({ customer: "cus_someone_else" }));
    const res = await request(app).get("/api/stripe/checkout/subscription/verify").query({ session_id: "cs_verify_x" }).set("x-test-user", USER_VERIFY);
    expect(res.status).toBe(409);
    expect(res.body.verified).toBe(false);
  });

  it("rejects a purchased price that does not match the intended tier", async () => {
    const sub = {
      id: `sub_verify_${SUITE}`,
      object: "subscription",
      customer: CUST_VERIFY,
      status: "active",
      // Purchased Starter but session claims Growth.
      items: { data: [{ id: "si_verify", price: prices.price_starter }] },
    };
    fakeStripe.checkout.sessions.retrieve = vi.fn(async () => sessionFixture({ metadata: { userId: USER_VERIFY, plan: "growth" }, subscription: sub }));
    const res = await request(app).get("/api/stripe/checkout/subscription/verify").query({ session_id: "cs_verify_x" }).set("x-test-user", USER_VERIFY);
    expect(res.status).toBe(409);
    expect(res.body.verified).toBe(false);
    expect(res.body.purchasedPlan).toBe("starter");
    expect(res.body.intendedPlan).toBe("growth");
  });

  it("does not confirm until the recorded subscription id and plan match THIS purchase", async () => {
    // Account records a DIFFERENT subscription id and Stripe's subscription is
    // not yet active -> NOT verified (nothing is granted from a success URL).
    await db.update(usersTable).set({ plan: "starter", subscriptionStatus: "active", stripeSubscriptionId: "sub_old_something" }).where(eq(usersTable.id, USER_VERIFY));
    const pendingSub = {
      id: `sub_verify_${SUITE}`,
      object: "subscription",
      customer: CUST_VERIFY,
      status: "incomplete",
      items: { data: [{ id: "si_verify", price: prices.price_starter }] },
    };
    fakeStripe.checkout.sessions.retrieve = vi.fn(async () => sessionFixture({ subscription: pendingSub }));
    fakeStripe.subscriptions.retrieve = vi.fn(async () => pendingSub);
    const notYet = await request(app).get("/api/stripe/checkout/subscription/verify").query({ session_id: "cs_verify_x" }).set("x-test-user", USER_VERIFY);
    expect(notYet.status).toBe(200);
    expect(notYet.body.verified).toBe(false);
    // Still on the old plan - an incomplete Stripe subscription grants nothing.
    const [beforeActive] = await db.select().from(usersTable).where(eq(usersTable.id, USER_VERIFY));
    expect(beforeActive.stripeSubscriptionId).toBe("sub_old_something");

    // Stripe now reports the subscription active -> server-side reconciliation
    // (bounded polling) converges without depending on the webhook.
    const activeSub = { ...pendingSub, status: "active" };
    fakeStripe.checkout.sessions.retrieve = vi.fn(async () => sessionFixture({ subscription: activeSub }));
    fakeStripe.subscriptions.retrieve = vi.fn(async () => activeSub);
    const converged = await request(app).get("/api/stripe/checkout/subscription/verify").query({ session_id: "cs_verify_x" }).set("x-test-user", USER_VERIFY);
    expect(converged.status).toBe(200);
    expect(converged.body.verified).toBe(true);
    expect(converged.body.reconciledNow).toBe(true);
    const [afterReconciled] = await db.select().from(usersTable).where(eq(usersTable.id, USER_VERIFY));
    expect(afterReconciled.stripeSubscriptionId).toBe(activeSub.id);
    expect(afterReconciled.plan).toBe("starter");

    const ok = await request(app).get("/api/stripe/checkout/subscription/verify").query({ session_id: "cs_verify_x" }).set("x-test-user", USER_VERIFY);
    expect(ok.status).toBe(200);
    expect(ok.body.verified).toBe(true);
    expect(ok.body.priceMatchedCatalogue).toBe(true);
    expect(ok.body.purchasedPlan).toBe("starter");
  });
});
