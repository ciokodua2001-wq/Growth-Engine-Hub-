/**
 * DB-backed HTTP proof that a verified Stripe financial event is never
 * acknowledged (HTTP 200) unless it was actually applied, and that redelivery
 * of the same event is exactly-once.
 *
 * Failure injection happens only in this test process by mocking the Stripe
 * subscription retrieval; signatures are real HMACs over the exact raw body.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import request from "supertest";
import crypto from "node:crypto";
import { eq } from "drizzle-orm";
import { db, usersTable, projectsTable, videoWalletsTable, videoSecondLogsTable } from "@workspace/db";

const SECRET = "whsec_local_fulfillment_recovery_fixture";
const { retrieve, syncProcess } = vi.hoisted(() => ({
  retrieve: vi.fn(),
  syncProcess: vi.fn(),
}));
vi.mock("../stripeClient.js", async () => {
  const { default: Stripe } = await import("stripe");
  const stripe = new Stripe("sk_test_local_fixture_no_network");
  return {
    getStripeSync: async () => ({ processWebhook: syncProcess }),
    getUncachableStripeClient: () => ({
      webhooks: stripe.webhooks,
      subscriptions: { retrieve },
      products: { retrieve: async () => ({ id: "prod_fixture", metadata: { plan: "growth" } }) },
      prices: { retrieve: async () => ({ id: "price_fixture", product: { id: "prod_fixture", metadata: { plan: "growth" } } }) },
    }),
  };
});
vi.mock("../routes/index.js", async () => ({ default: (await import("express")).default.Router() }));
vi.mock("../lib/betterAuth.js", () => ({ auth: { handler: () => new Response(null, { status: 404 }) } }));

const PACK_USER = `__wfr_pack_${crypto.randomUUID().slice(0, 8)}__`;
const SUB_USER = `__wfr_sub_${crypto.randomUUID().slice(0, 8)}__`;
const PACK_CUS = `cus_wfr_pack_${crypto.randomUUID().slice(0, 8)}`;
const SUB_CUS = `cus_wfr_sub_${crypto.randomUUID().slice(0, 8)}`;
const SUB_ID = `sub_wfr_${crypto.randomUUID().slice(0, 8)}`;
const SESSION_PACK = `cs_test_wfr_pack_${crypto.randomUUID().slice(0, 8)}`;
const SESSION_SUB = `cs_test_wfr_sub_${crypto.randomUUID().slice(0, 8)}`;
let projectId = 0;

const sign = (payload: string) => {
  const t = Math.floor(Date.now() / 1000);
  return `t=${t},v1=${crypto.createHmac("sha256", SECRET).update(`${t}.${payload}`).digest("hex")}`;
};
const packEvent = () =>
  JSON.stringify({
    id: `evt_wfr_pack_${crypto.randomUUID().slice(0, 8)}`, object: "event",
    type: "checkout.session.completed", api_version: "2024-06-20",
    created: Math.floor(Date.now() / 1000), livemode: false,
    data: { object: {
      id: SESSION_PACK, object: "checkout.session", mode: "payment", status: "complete",
      payment_status: "paid", amount_total: 4500, currency: "usd", customer: PACK_CUS,
      metadata: { type: "video_seconds", userId: PACK_USER, seconds: "300", plan: "starter" },
    } },
  });
const subEvent = () =>
  JSON.stringify({
    id: `evt_wfr_sub_${crypto.randomUUID().slice(0, 8)}`, object: "event",
    type: "checkout.session.completed", api_version: "2024-06-20",
    created: Math.floor(Date.now() / 1000), livemode: false,
    data: { object: {
      id: SESSION_SUB, object: "checkout.session", mode: "subscription", status: "complete",
      payment_status: "paid", amount_total: 24900, customer: SUB_CUS, subscription: SUB_ID,
      metadata: { userId: SUB_USER, plan: "growth" },
    } },
  });
const activeSub = () => ({
  id: SUB_ID, object: "subscription", status: "active", customer: SUB_CUS,
  metadata: { userId: SUB_USER },
  current_period_start: Math.floor(Date.now() / 1000),
  current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400,
  items: { data: [{ price: { id: "price_growth", product: { id: "prod_growth", metadata: { plan: "growth" } } } }] },
});

describe("webhook fulfillment recovery (database-backed HTTP)", () => {
  let app: typeof import("../app.js").default;
  beforeAll(async () => {
    process.env.STRIPE_WEBHOOK_SECRET = SECRET;
    app = (await import("../app.js")).default;
    await db.insert(usersTable).values({ id: PACK_USER, email: `${PACK_USER}@invalid.test`, plan: "starter", subscriptionStatus: "active", stripeCustomerId: PACK_CUS });
    await db.insert(usersTable).values({ id: SUB_USER, email: `${SUB_USER}@invalid.test`, plan: "trial", subscriptionStatus: "trial", stripeCustomerId: SUB_CUS });
    const [p] = await db.insert(projectsTable).values({ name: "wfr fixture", ownerId: SUB_USER, status: "active", plan: "trial" }).returning({ id: projectsTable.id });
    projectId = p.id;
  });
  beforeEach(() => { syncProcess.mockImplementation(async (payload: Buffer, signature: string) => {
    const Stripe = (await import("stripe")).default;
    new Stripe("sk_test_local_fixture_no_network").webhooks.constructEvent(payload, signature, SECRET);
  }); });
  afterAll(async () => {
    await db.delete(videoSecondLogsTable).where(eq(videoSecondLogsTable.userId, PACK_USER));
    await db.delete(videoSecondLogsTable).where(eq(videoSecondLogsTable.userId, SUB_USER));
    await db.delete(videoWalletsTable).where(eq(videoWalletsTable.userId, PACK_USER));
    await db.delete(videoWalletsTable).where(eq(videoWalletsTable.userId, SUB_USER));
    await db.delete(projectsTable).where(eq(projectsTable.id, projectId));
    await db.delete(usersTable).where(eq(usersTable.id, PACK_USER));
    await db.delete(usersTable).where(eq(usersTable.id, SUB_USER));
  });

  it("credits a paid pack exactly once across repeated signed deliveries", async () => {
    const payload = packEvent();
    for (let i = 0; i < 2; i += 1) {
      await request(app).post("/api/stripe/webhook").set("Content-Type", "application/json")
        .set("Stripe-Signature", sign(payload)).send(payload).expect(200);
    }
    const logs = await db.select().from(videoSecondLogsTable).where(eq(videoSecondLogsTable.userId, PACK_USER));
    const purchases = logs.filter((l) => l.type === "purchased_credit");
    expect(purchases).toHaveLength(1);
    expect(purchases[0]).toMatchObject({ secondsChanged: 300, blueprintChanged: 20, stripeSessionId: SESSION_PACK });
    const [wallet] = await db.select().from(videoWalletsTable).where(eq(videoWalletsTable.userId, PACK_USER));
    expect(wallet.monthlyVideoSeconds).toBe(120);
    expect(wallet.purchasedVideoSeconds).toBe(300);
    expect(wallet.purchasedBlueprints).toBe(20);

    const bad = await request(app).post("/api/stripe/webhook").set("Content-Type", "application/json")
      .set("Stripe-Signature", "t=1,v1=deadbeef").send(payload);
    expect(bad.status).toBe(400);
  });

  it("refuses to credit when currency, price or customer ownership does not match", async () => {
    const before = await db.select().from(videoSecondLogsTable).where(eq(videoSecondLogsTable.userId, PACK_USER));
    const base = () => JSON.parse(packEvent());
    const variants: Array<[string, (e: ReturnType<typeof base>) => void]> = [
      ["presentment currency is not commercial USD", (e) => { e.data.object.currency = "cad"; }],
      ["amount does not match catalogue price", (e) => { e.data.object.amount_total = 100; }],
      ["session customer is not the account's billing customer", (e) => { e.data.object.customer = "cus_someone_else"; }],
    ];
    for (const [, mutate] of variants) {
      const event = base();
      event.data.object.id = `cs_test_wfr_bad_${crypto.randomUUID().slice(0, 8)}`;
      mutate(event);
      const payload = JSON.stringify(event);
      const res = await request(app).post("/api/stripe/webhook").set("Content-Type", "application/json")
        .set("Stripe-Signature", sign(payload)).send(payload);
      expect(res.status).toBe(503);
    }
    const after = await db.select().from(videoSecondLogsTable).where(eq(videoSecondLogsTable.userId, PACK_USER));
    expect(after).toHaveLength(before.length);
  });

  it("never credits malformed bundle metadata or unconfirmed Checkout completion", async () => {
    const countCredits = async () =>
      (await db.select().from(videoSecondLogsTable).where(eq(videoSecondLogsTable.userId, PACK_USER)))
        .filter((l) => l.type === "purchased_credit").length;
    const before = await countCredits();
    const base = () => JSON.parse(packEvent());
    const freshSession = (e: ReturnType<typeof base>) => {
      e.data.object.id = `cs_test_wfr_mal_${crypto.randomUUID().slice(0, 8)}`;
      return e;
    };
    const malformed: Array<[string, (e: ReturnType<typeof base>) => void]> = [
      ["non-integer seconds metadata", (e) => { e.data.object.metadata.seconds = "300abc"; }],
      ["fractional seconds metadata", (e) => { e.data.object.metadata.seconds = "300.5"; }],
      ["missing seconds metadata", (e) => { delete e.data.object.metadata.seconds; }],
      ["missing userId metadata", (e) => { delete e.data.object.metadata.userId; }],
      ["missing session status", (e) => { delete e.data.object.status; }],
      ["missing payment_status", (e) => { delete e.data.object.payment_status; }],
      ["missing amount_total", (e) => { delete e.data.object.amount_total; }],
      ["non-integer amount_total", (e) => { e.data.object.amount_total = 4500.5; }],
      ["missing currency", (e) => { delete e.data.object.currency; }],
      ["missing mode", (e) => { delete e.data.object.mode; }],
    ];
    for (const [label, mutate] of malformed) {
      const event = freshSession(base());
      mutate(event);
      const payload = JSON.stringify(event);
      const res = await request(app).post("/api/stripe/webhook").set("Content-Type", "application/json")
        .set("Stripe-Signature", sign(payload)).send(payload);
      expect(res.status, label).toBe(503);
    }
    // Unpaid async Checkout is acknowledged as pending (no credit) until
    // checkout.session.async_payment_succeeded arrives.
    const pending = JSON.parse(packEvent());
    pending.data.object.id = `cs_test_wfr_pend_${crypto.randomUUID().slice(0, 8)}`;
    pending.data.object.payment_status = "unpaid";
    const pendingPayload = JSON.stringify(pending);
    await request(app).post("/api/stripe/webhook").set("Content-Type", "application/json")
      .set("Stripe-Signature", sign(pendingPayload)).send(pendingPayload).expect(200);
    // Not-yet-complete session with paid flag must also not credit.
    const open = JSON.parse(packEvent());
    open.data.object.id = `cs_test_wfr_open_${crypto.randomUUID().slice(0, 8)}`;
    open.data.object.status = "open";
    const openPayload = JSON.stringify(open);
    await request(app).post("/api/stripe/webhook").set("Content-Type", "application/json")
      .set("Stripe-Signature", sign(openPayload)).send(openPayload).expect(200);
    expect(await countCredits()).toBe(before);
  });

  it("returns 503 when activation cannot complete, then activates exactly once on redelivery", async () => {
    const payload = subEvent();
    retrieve.mockRejectedValueOnce(new Error("simulated Stripe outage"));
    const failed = await request(app).post("/api/stripe/webhook").set("Content-Type", "application/json")
      .set("Stripe-Signature", sign(payload)).send(payload);
    expect(failed.status).toBe(503);
    const [still] = await db.select().from(usersTable).where(eq(usersTable.id, SUB_USER));
    expect(still.plan).toBe("trial");

    retrieve.mockResolvedValue(activeSub());
    await request(app).post("/api/stripe/webhook").set("Content-Type", "application/json")
      .set("Stripe-Signature", sign(payload)).send(payload).expect(200);
    // Same event again: no duplicate allowance.
    await request(app).post("/api/stripe/webhook").set("Content-Type", "application/json")
      .set("Stripe-Signature", sign(payload)).send(payload).expect(200);

    const [user] = await db.select().from(usersTable).where(eq(usersTable.id, SUB_USER));
    expect(user.plan).toBe("growth");
    expect(user.subscriptionStatus).toBe("active");
    expect(user.stripeSubscriptionId).toBe(SUB_ID);
    const [project] = await db.select().from(projectsTable).where(eq(projectsTable.id, projectId));
    expect(project.plan).toBe("growth");
    const [wallet] = await db.select().from(videoWalletsTable).where(eq(videoWalletsTable.userId, SUB_USER));
    expect(wallet.monthlyVideoSeconds).toBe(750);
    expect(wallet.purchasedBlueprints).toBe(0);
    expect(wallet.purchasedVideoSeconds).toBe(0);
    const logs = await db.select().from(videoSecondLogsTable).where(eq(videoSecondLogsTable.userId, SUB_USER));
    expect(logs.filter((l) => l.type === "monthly_reset" && l.secondsChanged === 750)).toHaveLength(1);
  });
});
