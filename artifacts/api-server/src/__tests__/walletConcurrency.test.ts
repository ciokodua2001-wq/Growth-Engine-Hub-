/**
 * Concurrency-safe wallet initialisation and purchased-credit fulfilment.
 * Root cause of the parallel-suite failure: two simultaneous purchase
 * deliveries both observed a missing wallet and both inserted, violating the
 * unique wallet-per-account constraint. getOrCreateWallet now uses
 * insert-on-conflict + authoritative reread.
 */
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  db,
  usersTable,
  videoWalletsTable,
  videoSecondLogsTable,
  subscriptionRenewalFulfillmentsTable,
} from "@workspace/db";
import { getOrCreateWallet, creditPurchasedSeconds } from "../lib/videoWallet.js";
import { fulfilRenewal } from "../lib/renewalFulfillments.js";

const S = randomUUID().slice(0, 8);
const mk = (n: string) => `__wc_${n}_${S}__`;

async function newUser(tag: string) {
  const id = mk(tag);
  await db.delete(videoSecondLogsTable).where(eq(videoSecondLogsTable.userId, id));
  await db.delete(videoWalletsTable).where(eq(videoWalletsTable.userId, id));
  await db.delete(usersTable).where(eq(usersTable.id, id));
  await db.insert(usersTable).values({ id, email: `${id}@invalid.test`, plan: "starter", subscriptionStatus: "active" });
  return id;
}

const wallet = async (id: string) =>
  (await db.select().from(videoWalletsTable).where(eq(videoWalletsTable.userId, id)))[0];

describe("wallet initialisation race", () => {
  it("20 concurrent pack deliveries into a NEW wallet credit exactly one pack", async () => {
    const u = await newUser("new");
    const session = `cs_${S}_new`;
    await Promise.all(
      Array.from({ length: 20 }, () => creditPurchasedSeconds(u, 300, session, 45, "starter", 20).catch(() => undefined)),
    );
    const w = await wallet(u);
    expect(w.purchasedVideoSeconds).toBe(300);
    expect(w.purchasedBlueprints).toBe(20);
    const logs = await db.select().from(videoSecondLogsTable).where(eq(videoSecondLogsTable.userId, u));
    expect(logs.filter((l) => l.type === "monthly_reset").length).toBe(1); // one initial allocation only
  });

  it("20 concurrent deliveries into an EXISTING wallet add one pack", async () => {
    const u = await newUser("exist");
    await getOrCreateWallet(u, "starter");
    const session = `cs_${S}_exist`;
    await Promise.all(
      Array.from({ length: 20 }, () => creditPurchasedSeconds(u, 300, session, 45, "starter", 20).catch(() => undefined)),
    );
    const w = await wallet(u);
    expect(w.purchasedVideoSeconds).toBe(300);
    expect(w.purchasedBlueprints).toBe(20);
  });

  it("two distinct legitimate sessions credit 600s / 40 blueprints", async () => {
    const u = await newUser("two");
    await Promise.all([
      creditPurchasedSeconds(u, 300, `cs_${S}_a`, 45, "starter", 20),
      creditPurchasedSeconds(u, 300, `cs_${S}_b`, 45, "starter", 20),
    ]);
    const w = await wallet(u);
    expect(w.purchasedVideoSeconds).toBe(600);
    expect(w.purchasedBlueprints).toBe(40);
  });

  it("concurrent first-use wallet initialisation creates ONE wallet and ONE allocation log", async () => {
    const u = await newUser("init");
    await Promise.all(Array.from({ length: 12 }, () => getOrCreateWallet(u, "starter")));
    const rows = await db.select().from(videoWalletsTable).where(eq(videoWalletsTable.userId, u));
    expect(rows.length).toBe(1);
    const logs = await db.select().from(videoSecondLogsTable).where(eq(videoSecondLogsTable.userId, u));
    expect(logs.filter((l) => l.type === "monthly_reset").length).toBe(1);
  });

  it("concurrent purchase and wallet refresh loses no credits", async () => {
    const u = await newUser("mixed");
    await Promise.all([
      creditPurchasedSeconds(u, 300, `cs_${S}_m`, 45, "starter", 20),
      getOrCreateWallet(u, "starter"),
      getOrCreateWallet(u, "starter"),
    ]);
    const w = await wallet(u);
    expect(w.purchasedVideoSeconds).toBe(300);
    expect(w.purchasedBlueprints).toBe(20);
  });
});

describe("first-attempt renewal failure recovery", () => {
  it("a failure during wallet replenishment leaves a recoverable obligation, then fulfils exactly once", async () => {
    const u = await newUser("renew");
    const sub = `sub_wc_${S}`;
    const start = new Date("2026-01-01T00:00:00Z");
    await getOrCreateWallet(u, "starter");

    // NO marker pre-populated. Inject a genuine DB failure during wallet
    // replenishment (int4 overflow on the monthly allowance).
    const failed = await fulfilRenewal({
      userId: u,
      stripeSubscriptionId: sub,
      stripeInvoiceId: `in_wc_${S}`,
      billingReason: "subscription_cycle",
      periodStart: start,
      periodEnd: new Date("2026-02-01T00:00:00Z"),
      plan: "growth",
      monthlySecondsAlloc: 3_000_000_000,
      amountPaid: 24900,
    });
    expect(failed.fulfilled).toBe(false);

    const [afterFail] = await db
      .select()
      .from(subscriptionRenewalFulfillmentsTable)
      .where(eq(subscriptionRenewalFulfillmentsTable.stripeInvoiceId, `in_wc_${S}`));
    expect(afterFail).toBeTruthy();
    expect(afterFail.status).not.toBe("fulfilled");
    // plan must not have been partially applied
    const [userRow] = await db.select().from(usersTable).where(eq(usersTable.id, u));
    expect(userRow.plan).toBe("starter");

    // recovery: same obligation, no new payment
    const ok = await fulfilRenewal({
      userId: u,
      stripeSubscriptionId: sub,
      stripeInvoiceId: `in_wc_${S}`,
      billingReason: "subscription_cycle",
      periodStart: start,
      periodEnd: new Date("2026-02-01T00:00:00Z"),
      plan: "growth",
      monthlySecondsAlloc: 750,
      amountPaid: 24900,
    });
    expect(ok.fulfilled).toBe(true);

    const [marker] = await db
      .select()
      .from(subscriptionRenewalFulfillmentsTable)
      .where(eq(subscriptionRenewalFulfillmentsTable.stripeInvoiceId, `in_wc_${S}`));
    expect(marker.status).toBe("fulfilled");
    const w = await wallet(u);
    expect(w.monthlyVideoSeconds).toBe(750);
    expect(w.monthlySecondsUsed).toBe(0);
    expect(new Date(w.billingPeriodStart!).getTime()).toBe(start.getTime());
  });
});
