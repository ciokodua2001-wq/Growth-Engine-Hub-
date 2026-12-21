/**
 * DB-backed tests for transactional multi-channel campaign quota reservations
 * (atomic, idempotent, concurrent-safe, exactly-once release).
 * Runs against the isolated local `growthforge_test` database.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { db, usersTable, planUsageTable, campaignReservationsTable, projectsTable, trialTextOperationsTable } from "@workspace/db";
import { eq, and } from "drizzle-orm";
import {
  reserveCampaignQuota,
  finalizeCampaignReservation,
  releaseCampaignReservation,
  heartbeatCampaignReservation,
  reconcileStaleCampaignReservations,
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

  it("replay of a reserved key reports in-progress status without double-charging", async () => {
    await setUsed("social_posts", 0);
    const first = await reserveCampaignQuota({
      operationKey: "test_op_replay_status",
      userId: UID, plan: "get-going", projectId: null as unknown as number,
      items: items(1, 0, 0),
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.replay).toBe(false);
    expect(first.status).toBe("reserved");
    const second = await reserveCampaignQuota({
      operationKey: "test_op_replay_status",
      userId: UID, plan: "get-going", projectId: null as unknown as number,
      items: items(1, 0, 0),
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.replay).toBe(true);
    expect(second.status).toBe("reserved");
    expect(await used("social_posts")).toBe(1);
  });

  it("does not release a reserved campaign while child trial operations are in flight", async () => {
    const [proj] = await db.insert(projectsTable).values({
      name: "__camp_protect__",
      ownerId: UID,
      status: "active",
      plan: "get-going",
    }).returning({ id: projectsTable.id });
    const r = await reserveCampaignQuota({
      operationKey: "test_op_protect_campaign",
      userId: UID, plan: "get-going", projectId: proj.id,
      items: items(1, 0, 0),
    });
    expect(r.ok).toBe(true);
    await db.insert(trialTextOperationsTable).values({
      operationKey: "test_op_protect_child",
      userId: UID,
      projectId: proj.id,
      reservedUsd: 0.001,
      actualUsd: 0,
      status: "reserved",
      contentHash: "protect",
    });
    await db.update(campaignReservationsTable)
      .set({ updatedAt: new Date(Date.now() - 2 * 60 * 60 * 1000) })
      .where(eq(campaignReservationsTable.operationKey, "test_op_protect_campaign"));
    const released = await reconcileStaleCampaignReservations(30 * 60 * 1000);
    expect(released).toBe(0);
    const [row] = await db.select().from(campaignReservationsTable)
      .where(eq(campaignReservationsTable.operationKey, "test_op_protect_campaign"));
    expect(row.status).toBe("reserved");
    await db.delete(trialTextOperationsTable).where(eq(trialTextOperationsTable.operationKey, "test_op_protect_child"));
    await db.delete(projectsTable).where(eq(projectsTable.id, proj.id));
  });

  it("rejects conflicting reuse of a campaign operation identifier", async () => {
    await setUsed("social_posts", 0);
    const first = await reserveCampaignQuota({
      operationKey: "test_op_conflict_hash",
      userId: UID, plan: "get-going", projectId: null as unknown as number,
      items: items(1, 0, 0),
      contentHash: "hash-a",
    });
    expect(first.ok).toBe(true);
    const second = await reserveCampaignQuota({
      operationKey: "test_op_conflict_hash",
      userId: UID, plan: "get-going", projectId: null as unknown as number,
      items: items(1, 0, 0),
      contentHash: "hash-b",
    });
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.conflict).toBe(true);
    expect(await used("social_posts")).toBe(1);
  });

  it("replay of a finalized reservation returns persisted deliverable ids", async () => {
    await setUsed("social_posts", 0);
    const first = await reserveCampaignQuota({
      operationKey: "test_op_final_replay",
      userId: UID, plan: "get-going", projectId: null as unknown as number,
      items: items(1, 0, 0),
      contentHash: "same-hash",
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const result = { campaignId: 99, socialIds: [11, 12], emailIds: [21], adIds: [31] };
    const ok = await finalizeCampaignReservation("test_op_final_replay", result);
    expect(ok).toBe(true);
    const second = await reserveCampaignQuota({
      operationKey: "test_op_final_replay",
      userId: UID, plan: "get-going", projectId: null as unknown as number,
      items: items(1, 0, 0),
      contentHash: "same-hash",
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.replay).toBe(true);
    expect(second.status).toBe("finalized");
    expect(second.result).toEqual(result);
    expect(await used("social_posts")).toBe(1);
  });

  it("does not release an in-flight reservation with a recent heartbeat", async () => {
    await setUsed("social_posts", 0);
    const r = await reserveCampaignQuota({
      operationKey: "test_op_heartbeat",
      userId: UID, plan: "get-going", projectId: null as unknown as number,
      items: items(1, 0, 0),
    });
    expect(r.ok).toBe(true);
    await heartbeatCampaignReservation("test_op_heartbeat");
    await reconcileStaleCampaignReservations(500);
    const [row] = await db.select().from(campaignReservationsTable)
      .where(eq(campaignReservationsTable.operationKey, "test_op_heartbeat"));
    expect(row.status).toBe("reserved");
  });

  it("requires successful finalization before committing deliverable ids", async () => {
    await setUsed("social_posts", 0);
    const r = await reserveCampaignQuota({
      operationKey: "test_op_unfinalized",
      userId: UID, plan: "get-going", projectId: null as unknown as number,
      items: items(1, 0, 0),
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.result).toBeUndefined();
    const replay = await reserveCampaignQuota({
      operationKey: "test_op_unfinalized",
      userId: UID, plan: "get-going", projectId: null as unknown as number,
      items: items(1, 0, 0),
    });
    expect(replay.ok).toBe(true);
    if (!replay.ok) return;
    expect(replay.status).toBe("reserved");
    expect(replay.result == null).toBe(true);
  });

});