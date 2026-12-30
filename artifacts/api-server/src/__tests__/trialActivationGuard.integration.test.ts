/**
 * Commercial defect correction: POST /api/auth/start-trial is an ONBOARDING
 * action and must never downgrade, overwrite or reset an existing paid
 * subscription (previously it unconditionally wrote plan="trial" for whoever
 * called it - a paid customer could be flipped to trial while Stripe kept
 * billing them).
 *
 * Also covers trial one-shot semantics: an active trial replays its own expiry
 * (idempotent, never extended) and a spent trial is never re-issued.
 */
import { describe, it, expect, vi, afterAll } from "vitest";
import express from "express";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db, usersTable } from "@workspace/db";

vi.mock("../lib/supabaseAuth.js", () => ({
  getAuth: (req: { headers: Record<string, unknown> }) => ({
    userId: (req.headers["x-test-user"] as string) ?? null,
    sessionClaims: {},
  }),
}));

import authRouter from "../routes/auth.js";

const app = express();
app.use(express.json());
app.use("/api", authRouter);

const SUITE = randomUUID().slice(0, 8);
const PAID = `__tt_paid_${SUITE}__`;
const FRESH = `__tt_fresh_${SUITE}__`;
const SPENT = `__tt_spent_${SUITE}__`;

const FUTURE = new Date(Date.now() + 20 * 24 * 60 * 60 * 1000);
const PAST = new Date(Date.now() - 24 * 60 * 60 * 1000);

afterAll(async () => {
  await db.delete(usersTable).where(eq(usersTable.id, PAID));
  await db.delete(usersTable).where(eq(usersTable.id, FRESH));
  await db.delete(usersTable).where(eq(usersTable.id, SPENT));
});

async function seed(id: string, values: Partial<typeof usersTable.$inferInsert>) {
  await db.delete(usersTable).where(eq(usersTable.id, id));
  await db.insert(usersTable).values({ id, email: `${id}@example.test`, ...values });
}

async function load(id: string) {
  const [row] = await db.select().from(usersTable).where(eq(usersTable.id, id));
  return row!;
}

describe("start-trial cannot overwrite a paid subscription", () => {
  it("refuses a paid subscriber and leaves billing state untouched", async () => {
    await seed(PAID, {
      plan: "growth",
      subscriptionStatus: "active",
      stripeSubscriptionId: `sub_${SUITE}`,
      subscriptionPeriodStart: PAST,
      subscriptionPeriodEnd: FUTURE,
      trialEndsAt: null,
    });

    const res = await request(app).post("/api/auth/start-trial").set("x-test-user", PAID);
    expect(res.status).toBe(409);
    expect(String(res.body.error)).toMatch(/already have a paid/i);

    const row = await load(PAID);
    expect(row.plan).toBe("growth");
    expect(row.subscriptionStatus).toBe("active");
    expect(row.stripeSubscriptionId).toBe(`sub_${SUITE}`);
    expect(row.trialEndsAt).toBeNull();
  });

  it("refuses a subscriber whose plan was already downgraded in Stripe but still has a subscription link", async () => {
    await seed(`${PAID}_c`, {
      plan: "trial",
      subscriptionStatus: "trial",
      stripeSubscriptionId: `sub_${SUITE}_c`,
      trialEndsAt: null,
    });
    const res = await request(app).post("/api/auth/start-trial").set("x-test-user", `${PAID}_c`);
    expect(res.status).toBe(409);
    const row = await load(`${PAID}_c`);
    expect(row.trialEndsAt).toBeNull();
    await db.delete(usersTable).where(eq(usersTable.id, `${PAID}_c`));
  });

  it("activates exactly one 7-day trial and replays it idempotently", async () => {
    await seed(FRESH, { plan: "trial", subscriptionStatus: "trial", trialEndsAt: null });

    const first = await request(app).post("/api/auth/start-trial").set("x-test-user", FRESH);
    expect(first.status).toBe(200);
    const endsAt = new Date(first.body.trialEndsAt);
    const days = (endsAt.getTime() - Date.now()) / (24 * 60 * 60 * 1000);
    expect(days).toBeGreaterThan(6.9);
    expect(days).toBeLessThanOrEqual(7.01);

    const row = await load(FRESH);
    expect(row.plan).toBe("trial");
    expect(row.subscriptionStatus).toBe("trial");

    // Second call: same expiry, never extended.
    const second = await request(app).post("/api/auth/start-trial").set("x-test-user", FRESH);
    expect(second.status).toBe(200);
    expect(new Date(second.body.trialEndsAt).getTime()).toBe(endsAt.getTime());
    expect((await load(FRESH)).trialEndsAt?.getTime()).toBe(endsAt.getTime());
  });

  it("never re-issues a spent trial", async () => {
    await seed(SPENT, { plan: "trial", subscriptionStatus: "trial", trialEndsAt: PAST });

    const res = await request(app).post("/api/auth/start-trial").set("x-test-user", SPENT);
    expect(res.status).toBe(409);
    expect(String(res.body.error)).toMatch(/already been used/i);

    const row = await load(SPENT);
    expect(row.trialEndsAt?.getTime()).toBe(PAST.getTime());
  });

  it("rejects an unauthenticated caller", async () => {
    const res = await request(app).post("/api/auth/start-trial");
    expect(res.status).toBe(401);
  });
});
