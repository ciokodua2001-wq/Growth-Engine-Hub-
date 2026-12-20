import { describe, it, expect, beforeEach } from "vitest";
import { db, usersTable, conciergeRequestsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { resolveOnboardingEntitlement, generateOnboardingReference } from "../routes/concierge.js";

const U = "onb-ent-test";

async function cleanup() {
  await db.delete(conciergeRequestsTable).where(eq(conciergeRequestsTable.userId, U));
  await db.delete(usersTable).where(eq(usersTable.id, U));
}
beforeEach(cleanup);

async function setPlan(plan: string) {
  await db.insert(usersTable).values({ id: U, email: "onb@test.dev", plan, isTestAccount: true })
    .onConflictDoUpdate({ target: usersTable.id, set: { plan } });
}

describe("onboarding entitlement (server-side)", () => {
  it("reference format is GF-ONB-YYYY-XXXXXX", () => {
    expect(generateOnboardingReference()).toMatch(/^GF-ONB-\d{4}-[0-9A-F]{6}$/);
  });

  it("trial/starter/get-going are not eligible", async () => {
    for (const plan of ["trial", "starter", "get-going"]) {
      await setPlan(plan);
      const e = await resolveOnboardingEntitlement(U);
      expect(e.eligible).toBe(false);
      expect(e.canBook).toBe(false);
    }
  });

  it("growth = one 30-min session; agency = one 45-min session", async () => {
    await setPlan("growth");
    expect(await resolveOnboardingEntitlement(U)).toMatchObject({ eligible: true, durationMinutes: 30, completedCount: 0, canBook: true });
    await setPlan("agency");
    expect(await resolveOnboardingEntitlement(U)).toMatchObject({ eligible: true, durationMinutes: 45, completedCount: 0, canBook: true });
  });

  it("a completed session consumes the entitlement and blocks rebooking", async () => {
    await setPlan("growth");
    await db.insert(conciergeRequestsTable).values({ userId: U, status: "completed", plan: "growth", durationMinutes: 30 });
    const e = await resolveOnboardingEntitlement(U);
    expect(e.completedCount).toBe(1);
    expect(e.canBook).toBe(false);
  });

  it("cancelled/no_show sessions do not consume entitlement", async () => {
    await setPlan("agency");
    await db.insert(conciergeRequestsTable).values({ userId: U, status: "cancelled", plan: "agency" });
    await db.insert(conciergeRequestsTable).values({ userId: U, status: "no_show", plan: "agency" });
    const e = await resolveOnboardingEntitlement(U);
    expect(e.completedCount).toBe(0);
    expect(e.canBook).toBe(true);
  });
});
