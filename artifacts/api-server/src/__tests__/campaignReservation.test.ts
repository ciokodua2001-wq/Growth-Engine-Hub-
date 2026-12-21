/**
 * DB-backed tests for transactional multi-channel campaign quota reservations
 * (atomic, idempotent, concurrent-safe, exactly-once release).
 * Runs against the isolated local `growthforge_test` database.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { db, usersTable, planUsageTable, campaignReservationsTable } from "@workspace/db";
import { eq, and } from "drizzle-orm";
import {
  reserveCampaignQuota,
  finalizeCampaignReservation,
  releaseCampaignReservation,
} from "../lib/campaignReservation.js";

const UID = "__test_campaign_reservation__";
const PERIOD = new Date("2026-01-01T00:00:00.000Z");

async function cleanup() {
  await db.delete(campaignReservationsTable).where(eq(campaignReservationsTable.userId, UID));
  await db.delete(planUsageTable).where(eq(planUsageTable.userId, UID));
  await db.delete(usersTable).where(eq(usersTable.id, UID));
}

async function seed() {
  await cleanup();
  await db.insert(usersTable).values({
    id: UID,
    plan: "get-going",
    email: `${UID}@example.com`,
    subscriptionPeriodStart: PERIOD,
  });
}

async function used(feature: string): Promise<number> {
  const [row] = await db
    .select({ count: planUsageTable.count })
    .from(planUsageTable)
    .where(and(
      eq(planUsageTable.userId, UID),
      eq(planUsageTable.feature, feature),
      eq(planUsageTable.periodStart, PERIOD),
    ));
  return row?.count ?? 0;
}

async function setUsed(feature: string, count: number) {
  const [row] = await db.select({ id: planUsageTable.id }).from(planUsageTable)
    .where(and(eq(planUsageTable.userId, UID), eq(planUsageTable.feature, feature), eq(planUsageTable.periodStart, PERIOD)));
  if (row) {
    await db.update(planUsageTable).set({ count }).where(eq(planUsageTable.id, row.id));
  } else {
    await db.insert(planUsageTable).values({ userId: UID, feature, count, periodStart: PERIOD });
  }
}

const items = (social: number, email: number, ads: number) => [
  { feature: "social_posts" as const, amount: social },
  { feature: "email_campaigns" as const, amount: email },
  { feature: "ads" as const, amount: ads },
];

beforeAll(seed);
afterAll(cleanup);

describe("transactional campaign quota reservations", () => {
  it("reserves all channels atomically", async () => {
    const r = await reserveCampaignQuota({
      operationKey: "test_op_atomic",
      userId: UID, plan: "get-going", projectId: null as unknown as number,
      items: items(4, 1, 3),
    });
    expect(r.ok).toBe(true);
    expect(await used("social_posts")).toBe(4);
    expect(await used("email_campaigns")).toBe(1);
    expect(await used("ads")).toBe(3);
  });

  it("replays are idempotent (no double-consume)", async () => {
    const again = await reserveCampaignQuota({
      operationKey: "test_op_atomic",
      userId: UID, plan: "get-going", projectId: null as unknown as number,
      items: items(4, 1, 3),
    });
    expect(again.ok).toBe(true);
    expect(await used("social_posts")).toBe(4);
    expect(await used("ads")).toBe(3);
  });

  it("partial failure consumes nothing (all-or-nothing)", async () => {
    // Push email_campaigns to its get-going limit (30).
    await setUsed("email_campaigns", 30);
    const socialBefore = await used("social_posts");

    const r = await reserveCampaignQuota({
      operationKey: "test_op_partial_fail",
      userId: UID, plan: "get-going", projectId: null as unknown as number,
      items: items(4, 1, 3),
    });
    expect(r.ok).toBe(false);
    // social_posts must remain unchanged - no partial consumption.
    expect(await used("social_posts")).toBe(socialBefore);
  });

  it("concurrent requests cannot both consume the final allowance", async () => {
    await setUsed("social_posts", 99); // limit 100
    const [a, b] = await Promise.all([
      reserveCampaignQuota({ operationKey: "test_op_conc_a", userId: UID, plan: "get-going", projectId: null as unknown as number, items: items(1, 0, 0) }),
      reserveCampaignQuota({ operationKey: "test_op_conc_b", userId: UID, plan: "get-going", projectId: null as unknown as number, items: items(1, 0, 0) }),
    ]);
    const okCount = [a, b].filter((r) => r.ok).length;
    expect(okCount).toBe(1);
    expect(await used("social_posts")).toBe(100);
  });

  it("releases exactly once on failure", async () => {
    await setUsed("social_posts", 0);
    const r = await reserveCampaignQuota({
      operationKey: "test_op_release",
      userId: UID, plan: "get-going", projectId: null as unknown as number,
      items: items(2, 0, 0),
    });
    expect(r.ok).toBe(true);
    const afterReserve = await used("social_posts");

    await releaseCampaignReservation("test_op_release");
    await releaseCampaignReservation("test_op_release"); // duplicate release is a no-op
    expect(await used("social_posts")).toBe(afterReserve - 2);

    // finalize should be a no-op on an already-released reservation
    await finalizeCampaignReservation("test_op_release");
    expect(await used("social_posts")).toBe(afterReserve - 2);
  });
});
