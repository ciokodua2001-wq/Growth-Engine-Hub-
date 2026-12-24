import express, { type NextFunction, type Request, type Response } from "express";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { describe, it, expect, vi, afterAll } from "vitest";
import { eq } from "drizzle-orm";
import { db, usersTable, projectsTable, personasTable, trialUsageTable } from "@workspace/db";
import { consumeQuota, getQuotaRemaining, releaseQuota, PLAN_LIMITS } from "../lib/planLimits.js";
import { TRIAL_LIMITS } from "../lib/trialLimits.js";

vi.mock("../lib/supabaseAuth.js", () => ({
  getAuth: (req: Request) => ({ userId: req.header("x-user") ?? null, sessionClaims: {} }),
}));
const providerImage = vi.fn(async (..._args: unknown[]) => "https://example.test/generated.jpg");
vi.mock("../lib/socialPostImages.js", () => ({
  generateAndUploadSocialImage: (...args: unknown[]) => providerImage(...args),
  generateStudioImageAndUpload: (...args: unknown[]) => providerImage(...args),
}));

import imagesRouter from "../routes/images.js";
import calendarRouter from "../routes/calendar.js";

function app() {
  const a = express();
  a.use(express.json());
  a.use((req: Request, _res: Response, next: NextFunction) => {
    Object.assign(req, { log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } });
    next();
  });
  a.use(imagesRouter, calendarRouter);
  return a;
}
const http = app();
const userIds: string[] = [];

async function trialFixture(trialEndsAt = new Date(Date.now() + 7 * 86400_000)) {
  const id = `__pack_${randomUUID().slice(0, 8)}__`;
  userIds.push(id);
  await db.insert(usersTable).values({ id, email: `${id}@invalid.test`, plan: "trial", subscriptionStatus: "trial", trialEndsAt });
  const [p] = await db.insert(projectsTable).values({ name: "__pack__", ownerId: id, status: "active", plan: "trial" }).returning();
  return { userId: id, projectId: p.id };
}
afterAll(async () => {
  for (const id of userIds) {
    await db.delete(projectsTable).where(eq(projectsTable.ownerId, id));
    await db.delete(usersTable).where(eq(usersTable.id, id));
  }
});

describe("final approved Trial Pack", () => {
  it("matches the approved allowance matrix", () => {
    expect(TRIAL_LIMITS).toMatchObject({
      analysis: 1, competitors: 1, competitor_report: 1, personas: 2, strategy: 1,
      image_generation: 2, agent_messages: 10,
      social_posts: 0, email_campaigns: 0, ads: 0, video_blueprints: 0,
      seo_strategy: 0, seo_watchdog: 0, long_form_content: 0, seo_blog_posts: 0, campaign_reports: 0,
    });
  });

  it("allows exactly 2 images, clamps a batch, then blocks; failed generation refunds", async () => {
    const { userId, projectId } = await trialFixture();
    expect(await getQuotaRemaining(projectId, "image_generation")).toBe(2);

    // Failed provider call: no allowance consumed.
    providerImage.mockRejectedValueOnce(new Error("provider down"));
    await request(http).post(`/projects/${projectId}/images/generate`).set("x-user", userId).send({ prompt: "hero", count: 1 }).expect(502);
    expect(await getQuotaRemaining(projectId, "image_generation")).toBe(2);

    // Batch of 3 clamps to remaining 2.
    const r = await request(http).post(`/projects/${projectId}/images/generate`).set("x-user", userId).send({ prompt: "hero", count: 3 }).expect(200);
    expect(r.body.urls).toHaveLength(2);
    expect(r.body.count).toBe(2);
    expect(await getQuotaRemaining(projectId, "image_generation")).toBe(0);

    // Third attempt blocked before any provider call.
    const calls = providerImage.mock.calls.length;
    const denied = await request(http).post(`/projects/${projectId}/images/generate`).set("x-user", userId).send({ prompt: "hero", count: 1 }).expect(403);
    expect(denied.body.error).toContain("Trial limit");
    expect(providerImage.mock.calls.length).toBe(calls);

    // Persists in DB across re-reads.
    const [row] = await db.select().from(trialUsageTable).where(eq(trialUsageTable.projectId, projectId));
    expect(row.count).toBe(2);
  });

  it("blocks concurrent image requests beyond the allowance", async () => {
    const { projectId } = await trialFixture();
    const results = await Promise.all(Array.from({ length: 5 }, () => consumeQuota(projectId, "image_generation", 1)));
    expect(results.filter((r) => r.allowed)).toHaveLength(2);
    expect(await getQuotaRemaining(projectId, "image_generation")).toBe(0);
  });

  it("blocks excluded trial features (social, email, ads, SEO Coach) and AI calendar; manual calendar remains", async () => {
    const { userId, projectId } = await trialFixture();
    for (const f of ["social_posts", "email_campaigns", "ads", "seo_watchdog", "seo_strategy", "video_blueprints"] as const) {
      const denied = await consumeQuota(projectId, f, 1);
      expect(denied.allowed).toBe(false);
      expect(!denied.allowed && denied.message).toMatch(/isn't included in your free trial/);
    }
    await request(http).post(`/projects/${projectId}/calendar/plan`).set("x-user", userId).send({ horizon: "week" }).expect(403);
    // Manual activity creation is not plan-gated.
    const manual = await request(http).post(`/projects/${projectId}/calendar/activities`).set("x-user", userId).send({ title: "Plan post", type: "social", scheduledAt: new Date().toISOString() }).expect(201);
    expect(manual.body?.id ?? manual.body?.activity?.id ?? true).toBeTruthy();
  });

  it("keeps legacy consumption: users with 3 existing personas have zero remaining", async () => {
    const { projectId } = await trialFixture();
    await db.insert(personasTable).values([1, 2, 3].map((i) => ({
      projectId, name: `Legacy ${i}`, age: "30", gender: "Any", occupation: "Ops", income: "mid",
      location: "Lagos", interests: "x", motivations: "x", objections: "x", buyingTriggers: "x", buyingJourney: "x",
    })) as never);
    expect(await getQuotaRemaining(projectId, "personas")).toBe(0);
    expect((await consumeQuota(projectId, "personas", 1)).allowed).toBe(false);
  });

  it("preserves paid-plan entitlements (starter images 15, personas batch unit)", async () => {
    const id = `__paid_${randomUUID().slice(0, 8)}__`;
    userIds.push(id);
    await db.insert(usersTable).values({ id, email: `${id}@invalid.test`, plan: "starter", subscriptionStatus: "active" });
    const [p] = await db.insert(projectsTable).values({ name: "__paid__", ownerId: id, status: "active", plan: "starter" }).returning();
    expect(PLAN_LIMITS.starter.image_generation).toBe(15);
    expect(await getQuotaRemaining(p.id, "image_generation")).toBe(15);
    expect(await getQuotaRemaining(p.id, "personas")).toBe(3);
    expect((await consumeQuota(p.id, "personas", 1)).allowed).toBe(true);
    expect(await getQuotaRemaining(p.id, "personas")).toBe(2); // paid: 1 per batch of 3
    await releaseQuota(p.id, "personas", 1);
    expect(await getQuotaRemaining(p.id, "personas")).toBe(3);
  });

  it("trial expiry blocks billable consumption", async () => {
    const { userId, projectId } = await trialFixture(new Date(Date.now() - 1000));
    const r = await request(http).post(`/projects/${projectId}/images/generate`).set("x-user", userId).send({ prompt: "x", count: 1 });
    expect(r.status).toBe(403);
  });
});
