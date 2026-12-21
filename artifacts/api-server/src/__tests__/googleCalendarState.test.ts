import { describe, it, expect, beforeEach } from "vitest";
import { db, googleCalendarConnectionsTable } from "@workspace/db";
import { eq, and, gt } from "drizzle-orm";
import { hashState } from "../lib/googleCalendar.js";

async function cleanup() {
  await db.delete(googleCalendarConnectionsTable);
}
beforeEach(cleanup);

/** Mirrors the callback's atomic single-use consumption UPDATE. */
async function consume(state: string) {
  const [existing] = await db.select().from(googleCalendarConnectionsTable).limit(1);
  if (!existing?.pendingState) return null;
  const [consumed] = await db.update(googleCalendarConnectionsTable)
    .set({ pendingState: null, pendingStateExpiresAt: null, pendingStateActorId: null })
    .where(and(
      eq(googleCalendarConnectionsTable.id, existing.id),
      eq(googleCalendarConnectionsTable.pendingState, hashState(state)),
      gt(googleCalendarConnectionsTable.pendingStateExpiresAt, new Date()),
    ))
    .returning();
  return consumed ?? null;
}

async function seed(state: string, expiresInMs: number, actor = "admin-1") {
  await db.insert(googleCalendarConnectionsTable).values({
    googleEmail: "onboarding@usegrowthforge.com",
    pendingState: hashState(state),
    pendingStateExpiresAt: new Date(Date.now() + expiresInMs),
    pendingStateActorId: actor,
    status: "connecting",
  });
}

describe("Google OAuth state consumption (session binding)", () => {
  it("matching state consumes atomically", async () => {
    await seed("state-abc", 60_000);
    expect((await consume("state-abc"))?.id).toBeTruthy();
  });

  it("mismatched state is rejected and does not consume", async () => {
    await seed("state-abc", 60_000);
    expect(await consume("wrong-state")).toBeNull();
    // original state still consumable
    expect((await consume("state-abc"))?.id).toBeTruthy();
  });

  it("replayed state is rejected (single-use)", async () => {
    await seed("state-abc", 60_000);
    expect((await consume("state-abc"))?.id).toBeTruthy();
    expect(await consume("state-abc")).toBeNull(); // replay fails
  });

  it("expired state is rejected", async () => {
    await seed("state-exp", -1000); // already expired
    expect(await consume("state-exp")).toBeNull();
  });

  it("missing pending state is rejected", async () => {
    expect(await consume("anything")).toBeNull();
  });
});
