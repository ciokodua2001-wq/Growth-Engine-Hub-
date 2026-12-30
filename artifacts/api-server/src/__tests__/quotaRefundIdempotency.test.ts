/**
 * Commercial defect correction: unsuccessful generations must not consume a
 * customer's monthly allowance, and a single failure must never refund twice
 * (a double refund would hand out credits the customer never paid for).
 *
 * Covers createQuotaRefund:
 *  - a reservation is released exactly once, even when the handle is invoked
 *    from several error paths;
 *  - repeating the handle cannot push usage below zero;
 *  - a second, independent request (a client retry) refunds only its own
 *    reservation, so retries never mint credits.
 */
import { describe, it, expect, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db, usersTable, projectsTable, planUsageTable } from "@workspace/db";
import { consumeQuota, createQuotaRefund, getQuotaRemaining, resolvePeriodStart } from "../lib/planLimits.js";

const SUITE = randomUUID().slice(0, 8);
const OWNER = `__qr_${SUITE}__`;
let projectId = 0;

afterAll(async () => {
  await db.delete(planUsageTable).where(eq(planUsageTable.userId, OWNER));
  await db.delete(projectsTable).where(eq(projectsTable.ownerId, OWNER));
  await db.delete(usersTable).where(eq(usersTable.id, OWNER));
});

describe("quota refunds are idempotent", () => {
  it("releases a reservation exactly once even when several error paths refund", async () => {
    await db.insert(usersTable).values({
      id: OWNER,
      email: `qr_${SUITE}@example.test`,
      plan: "starter",
      subscriptionStatus: "active",
    });
    const [project] = await db
      .insert(projectsTable)
      .values({ name: `QR ${SUITE}`, ownerId: OWNER, plan: "starter" })
      .returning();
    projectId = project!.id;

    const periodStart = await resolvePeriodStart(OWNER);
    // Start from a clean counter for this period.
    await db.delete(planUsageTable).where(eq(planUsageTable.userId, OWNER));

    const baseline = await getQuotaRemaining(projectId, "social_posts");
    expect(baseline).toBe(50); // Starter: 50 social posts / month

    // Reserve 5 posts (like a 5-post generation request).
    const reserved = await consumeQuota(projectId, "social_posts", 5);
    expect(reserved.allowed).toBe(true);
    expect(await getQuotaRemaining(projectId, "social_posts")).toBe(45);

    const refund = createQuotaRefund(projectId, "social_posts", 5);

    // The text stage fails, then a generic error handler also refunds, then a
    // finalizer tries again: allowance must return to 50 exactly once.
    await refund();
    await refund();
    await refund();

    expect(await getQuotaRemaining(projectId, "social_posts")).toBe(50);

    const [row] = await db
      .select({ count: planUsageTable.count })
      .from(planUsageTable)
      .where(eq(planUsageTable.userId, OWNER));
    expect(row?.count ?? 0).toBe(0);
    expect(periodStart).toBeInstanceOf(Date);
  });

  it("never pushes usage below zero when a refund exceeds the reservation", async () => {
    // Two independent failed requests: each reserves 1 and refunds 1.
    for (let i = 0; i < 2; i++) {
      const r = await consumeQuota(projectId, "email_campaigns", 1);
      expect(r.allowed).toBe(true);
      await createQuotaRefund(projectId, "email_campaigns", 1)();
    }
    // A stray extra refund must clamp at 0, not create a negative balance.
    await createQuotaRefund(projectId, "email_campaigns", 1)();

    const [row] = await db
      .select({ count: planUsageTable.count })
      .from(planUsageTable)
      .where(eq(planUsageTable.userId, OWNER));
    const total = row?.count ?? 0;
    expect(total).toBeGreaterThanOrEqual(0);
    expect(await getQuotaRemaining(projectId, "email_campaigns")).toBe(10);
  });
});
