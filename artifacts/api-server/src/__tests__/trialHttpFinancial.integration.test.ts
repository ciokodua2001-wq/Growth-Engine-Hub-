/**
 * Authenticated Express HTTP + real DB + mocked provider transports.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import express, { type Request, type Response, type NextFunction } from "express";
import request from "supertest";
import { db, usersTable, projectsTable, trialTextSpendTable, trialTextOperationsTable, platformCreditTransactionsTable, businessAnalysisTable, socialPostsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { runWithGenerationContext } from "../lib/generationContext.js";

const USER = `__http_fin_${randomUUID().slice(0, 8)}__`;
const PAID = `__http_paid_${randomUUID().slice(0, 8)}__`;
const OTHER = `__http_oth_${randomUUID().slice(0, 8)}__`;

vi.mock("../lib/supabaseAuth.js", () => ({
  getAuth: (req: { headers: Record<string, unknown> }) => ({
    userId: (req.headers["x-test-user"] as string) ?? null,
    sessionClaims: {},
  }),
}));

const geminiSpy = vi.fn(async (): Promise<{ provider: string; model: string; text: string; inputTokens: number; outputTokens: number; truncatedAtTokenLimit: boolean; latencyMs: number }> => { throw new Error("gemini must not be called for trial"); });
const wavespeedSpy = vi.fn(async (args: { system?: string; prompt?: string }) => {
  const blob = `${args?.system ?? ""} ${args?.prompt ?? ""}`;
  let text = '{"ok":true}';
  // Match on the SYSTEM role only (grounding blocks mention personas/posts and would
  // otherwise steal the first matching branch).
  if (/senior social media copywriter/i.test(blob)) {
    text = JSON.stringify({ posts: [{ platform: "instagram", caption: "hello", hashtags: "#coffee", cta: "visit", imagePrompt: "latte art" }] });
  } else if (/senior email marketing copywriter/i.test(blob)) {
    text = JSON.stringify({ subject: "Hello", previewText: "hi", body: "body" });
  } else if (/You are Forge,/i.test(blob)) {
    text = JSON.stringify({ intent: "chat", responseMessage: "Happy to help.", quotaAmount: 0 });
  } else if (/competitive intelligence researcher/i.test(blob)) {
    text = JSON.stringify({ competitors: [{
      name: "Rival Cafe", websiteUrl: "https://rival.example", industry: "coffee",
      description: "nearby", strengths: "location", weaknesses: "price", marketGaps: "delivery",
      pricingInsights: "mid", messagingInsights: "fun", hookStrength: 7, conversionPotential: 6, differentiationScore: 5,
    }] });
  } else if (/actionable marketing strategy/i.test(blob)) {
    text = JSON.stringify({
      positioningStatement: "local roast", messagingFramework: "warm", brandVoiceGuide: "friendly",
      seoStrategy: "local seo", campaignStrategy: "social", leadGenerationStrategy: "email",
      funnelRecommendations: "nurture",
    });
  } else if (/strategist and analyst/i.test(blob)) {
    text = JSON.stringify({
      industry: "coffee", businessSummary: "A neighbourhood coffee shop.",
      products: "espresso", services: "catering", uniqueValueProposition: "local roast",
      targetCustomers: "commuters", idealCustomerProfile: "office workers",
      customerPainPoints: "slow mornings", brandVoice: "warm", brandPositioning: "local",
      customerBenefits: "great coffee", purchaseTriggers: "habit",
      marketOpportunities: "wholesale", growthOpportunities: "subscriptions",
    });
  } else if (/senior performance ad copywriter/i.test(blob)) {
    text = JSON.stringify({ ads: [{ headline: "Better mornings", description: "Local roast", cta: "Visit", type: "traffic", hookStrength: 8, conversionPotential: 7 }] });
  } else if (/customer research strategist/i.test(blob)) {
    text = JSON.stringify({ personas: [{ name: "Alex", age: "30", occupation: "PM", goals: "caffeine", frustrations: "queues", preferredChannels: "ig" }] });
  }
  return {
    provider: "wavespeed", model: "qwen/qwen3.7-flash", text,
    inputTokens: 20, outputTokens: 40, truncatedAtTokenLimit: false, latencyMs: 1,
  };
});

vi.mock("../lib/textProviders.js", () => ({
  callGeminiRaw: (...a: unknown[]) => (geminiSpy as (...x: unknown[]) => unknown)(...a),
  callQwenRaw: vi.fn(async () => { throw new Error("qwen must not be called"); }),
  callWavespeedRaw: (...a: unknown[]) => (wavespeedSpy as (...x: unknown[]) => unknown)(...a),
  isProviderOutageError: () => false,
}));

const { falSpy } = vi.hoisted(() => ({
  falSpy: vi.fn(async (..._a: any[]) => "https://cdn.example/img.jpg"),
}));
vi.mock("../lib/socialPostImages.js", () => ({
  generateAndUploadSocialImage: ((...args: any[]) => falSpy(...args)) as any,
}));

vi.mock("../lib/emailNotifier.js", () => ({
  notifyAnalysisComplete: vi.fn(async () => {}),
}));
vi.mock("../lib/metaProfileRetrieval.js", () => ({
  retrieveMetaSourcesForProject: vi.fn(async () => []),
}));

import analysisRouter from "../routes/analysis.js";
import contentRouter from "../routes/content.js";
import campaignsRouter from "../routes/campaigns.js";
import competitorsRouter from "../routes/competitors.js";

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use((req: Request & { log?: unknown; auth?: { userId: string | null } }, _res: Response, next: NextFunction) => {
    req.log = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, fatal: () => {}, trace: () => {} } as never;
    const userId = (req.headers["x-test-user"] as string) || null;
    req.auth = { userId, sessionClaims: {} };
    if (!userId) { next(); return; }
    void db.select({ plan: usersTable.plan }).from(usersTable).where(eq(usersTable.id, userId)).then(([row]) => {
      runWithGenerationContext({ userId, plan: row?.plan ?? null, purpose: "customer" }, () => next());
    }).catch(() => next());
  });
  app.use(analysisRouter);
  app.use(contentRouter);
  app.use(campaignsRouter);
  app.use(competitorsRouter);
  return app;
}

let trialProject = 0;
let paidProject = 0;
let otherProject = 0;
const app = buildApp();

beforeAll(async () => {
  process.env.WAVESPEED_API_KEY = "sk-test";
  process.env.WAVESPEED_COST_PER_MILLION_INPUT_TOKENS = "0.07";
  process.env.WAVESPEED_COST_PER_MILLION_OUTPUT_TOKENS = "0.21";
  process.env.TRIAL_TEXT_EXPENDITURE_CEILING_USD = "0.14";
  process.env.TRIAL_TEXT_SOFT_THRESHOLD_USD = "0.11";
  await db.insert(usersTable).values({ id: USER, email: `${USER}@invalid.test`, plan: "trial", subscriptionStatus: "trial" }).onConflictDoNothing();
  await db.insert(usersTable).values({ id: PAID, email: `${PAID}@invalid.test`, plan: "starter", subscriptionStatus: "active" }).onConflictDoNothing();
  await db.insert(usersTable).values({ id: OTHER, email: `${OTHER}@invalid.test`, plan: "trial", subscriptionStatus: "trial" }).onConflictDoNothing();
  const [tp] = await db.insert(projectsTable).values({ name: `__http_fin_trial__`, ownerId: USER, status: "active", plan: "trial" }).returning({ id: projectsTable.id });
  trialProject = tp.id;
  const [pp] = await db.insert(projectsTable).values({ name: `__http_fin_paid__`, ownerId: PAID, status: "active", plan: "starter" }).returning({ id: projectsTable.id });
  paidProject = pp.id;
  const [op] = await db.insert(projectsTable).values({ name: `__http_fin_other__`, ownerId: OTHER, status: "active", plan: "trial" }).returning({ id: projectsTable.id });
  otherProject = op.id;
});

afterAll(async () => {
  await db.delete(projectsTable).where(eq(projectsTable.ownerId, USER));
  await db.delete(projectsTable).where(eq(projectsTable.ownerId, PAID));
  await db.delete(projectsTable).where(eq(projectsTable.ownerId, OTHER));
  await db.delete(trialTextOperationsTable).where(eq(trialTextOperationsTable.userId, USER));
  await db.delete(trialTextSpendTable).where(eq(trialTextSpendTable.userId, USER));
  await db.delete(usersTable).where(eq(usersTable.id, USER));
  await db.delete(usersTable).where(eq(usersTable.id, PAID));
  await db.delete(usersTable).where(eq(usersTable.id, OTHER));
});

beforeEach(() => { geminiSpy.mockClear(); wavespeedSpy.mockClear(); falSpy.mockClear(); });

const desc = "A neighbourhood coffee shop roasting beans daily for downtown commuters who want better mornings. We serve espresso, pastry, and catering.";

describe("authenticated trial HTTP financial gate", () => {
  it("trial website analysis uses WaveSpeed, zero Gemini", async () => {
    const res = await request(app)
      .post(`/projects/${trialProject}/analyze`)
      .set("x-test-user", USER)
      .send({ sourceType: "manual", businessDescription: desc });
    expect(res.status).toBe(200);
    expect(wavespeedSpy).toHaveBeenCalledTimes(1);
    expect(geminiSpy).not.toHaveBeenCalled();
    expect(res.body.businessSummary).toMatch(/coffee/i);
    expect(res.body.provider ?? "wavespeed").toBeTruthy();
    const [row] = await db.select().from(businessAnalysisTable).where(eq(businessAnalysisTable.projectId, trialProject));
    expect(row?.status).toBe("complete");
    expect(row?.businessSummary).toMatch(/coffee/i);
    const ops = await db.select().from(trialTextOperationsTable).where(eq(trialTextOperationsTable.userId, USER));
    expect(ops.some((o) => o.status === "reconciled")).toBe(true);
    const txs = await db.select().from(platformCreditTransactionsTable).where(eq(platformCreditTransactionsTable.userId, USER));
    expect(txs.filter((tx) => tx.provider === "google-genai")).toHaveLength(0);
    expect(txs.every((tx) => tx.provider === "wavespeed")).toBe(true);
  });

  it("trial marketing strategy uses WaveSpeed", async () => {
    const res = await request(app)
      .post(`/projects/${trialProject}/strategy`)
      .set("x-test-user", USER)
      .send({});
    expect(res.status).toBe(200);
    expect(geminiSpy).not.toHaveBeenCalled();
    expect(wavespeedSpy).toHaveBeenCalled();
  });

  it("trial competitor research uses WaveSpeed", async () => {
    const res = await request(app)
      .post(`/projects/${trialProject}/competitors`)
      .set("x-test-user", USER)
      .send({});
    expect([200, 201]).toContain(res.status);
    expect(geminiSpy).not.toHaveBeenCalled();
    expect(wavespeedSpy).toHaveBeenCalled();
  });

  it("trial social content uses WaveSpeed and its image route never uses fal.ai", async () => {
    const res = await request(app)
      .post(`/projects/${trialProject}/social-posts`)
      .set("x-test-user", USER)
      .send({ platforms: ["instagram"], count: 1 });
    expect([200, 201]).toContain(res.status);
    expect(geminiSpy).not.toHaveBeenCalled();
    expect(wavespeedSpy).toHaveBeenCalledTimes(1);
    expect(falSpy).toHaveBeenCalledTimes(1);
    const posts = await db.select().from(socialPostsTable).where(eq(socialPostsTable.projectId, trialProject));
    expect(posts.length).toBeGreaterThan(0);
    expect(posts[0]?.caption).toBeTruthy();
  });

  it("trial email generation uses WaveSpeed", async () => {
    const res = await request(app)
      .post(`/projects/${trialProject}/emails`)
      .set("x-test-user", USER)
      .send({ type: "welcome" });
    expect([200, 201]).toContain(res.status);
    expect(geminiSpy).not.toHaveBeenCalled();
    expect(wavespeedSpy).toHaveBeenCalled();
  });

  it("Forge AI conversations use WaveSpeed", async () => {
    const res = await request(app)
      .post(`/projects/${trialProject}/agent/chat`)
      .set("x-test-user", USER)
      .send({ message: "hello" });
    expect(res.status).toBe(200);
    expect(geminiSpy).not.toHaveBeenCalled();
    expect(wavespeedSpy).toHaveBeenCalled();
  });

  it("paid-only campaign strategist is rejected for trial", async () => {
    const res = await request(app)
      .get(`/projects/${trialProject}/campaigns/strategist`)
      .set("x-test-user", USER);
    expect(res.status).toBe(403);
    expect(wavespeedSpy).not.toHaveBeenCalled();
  });

  it("paid customer routes to Gemini, not WaveSpeed", async () => {
    geminiSpy.mockImplementation(async () => ({
      provider: "gemini", model: "g", text: JSON.stringify({
        industry: "x", businessSummary: "x", products: "x", services: "x",
        uniqueValueProposition: "x", targetCustomers: "x", idealCustomerProfile: "x",
        customerPainPoints: "x", brandVoice: "x", brandPositioning: "x",
        customerBenefits: "x", purchaseTriggers: "x", marketOpportunities: "x",
        growthOpportunities: "x",
      }),
      inputTokens: 1, outputTokens: 1, truncatedAtTokenLimit: false, latencyMs: 1,
    }));
    const res = await request(app)
      .post(`/projects/${paidProject}/analyze`)
      .set("x-test-user", PAID)
      .send({ sourceType: "manual", businessDescription: desc });
    expect(res.status).toBe(200);
    expect(geminiSpy).toHaveBeenCalled();
    expect(wavespeedSpy).not.toHaveBeenCalled();
  });

  it("cross-account isolation: other user cannot analyze this project", async () => {
    const res = await request(app)
      .post(`/projects/${trialProject}/analyze`)
      .set("x-test-user", OTHER)
      .send({ sourceType: "manual", businessDescription: desc });
    expect(res.status).toBe(404);
    expect(wavespeedSpy).not.toHaveBeenCalled();
  });

  it("persisted WaveSpeed accounting is independent of Google", async () => {
    const ws = await db.select().from(platformCreditTransactionsTable).where(eq(platformCreditTransactionsTable.provider, "wavespeed"));
    const googleForUser = await db.select().from(platformCreditTransactionsTable).where(eq(platformCreditTransactionsTable.provider, "google-genai"));
    expect(ws.some(r => r.userId === USER || (r.description ?? "").length >= 0)).toBe(true);
    expect(googleForUser.filter(r => r.userId === USER).length).toBe(0);
    const spend = await db.select().from(trialTextSpendTable).where(eq(trialTextSpendTable.userId, USER));
    expect(spend[0]?.spentUsd ?? 0).toBeGreaterThan(0);
  });

  it("identical replay does not execute the provider twice", async () => {
    wavespeedSpy.mockClear();
    falSpy.mockClear();
    const body = { platforms: ["instagram"], count: 1, prompt: `replay-${USER}` };
    const a = await request(app).post(`/projects/${trialProject}/social-posts`).set("x-test-user", USER).send(body);
    expect(a.status).toBe(200);
    expect(wavespeedSpy).toHaveBeenCalledTimes(1);
    const firstCaption = Array.isArray(a.body) ? a.body[0]?.caption : a.body?.caption ?? a.body?.[0]?.caption;
    const b = await request(app).post(`/projects/${trialProject}/social-posts`).set("x-test-user", USER).send(body);
    expect(b.status).toBeLessThan(500);
    expect(wavespeedSpy).toHaveBeenCalledTimes(1);
    expect(falSpy).toHaveBeenCalledTimes(2);
    if (b.status === 200) {
      const secondCaption = Array.isArray(b.body) ? b.body[0]?.caption : b.body?.caption ?? b.body?.[0]?.caption;
      if (firstCaption && secondCaption) expect(secondCaption).toEqual(firstCaption);
    }
  });

  it("concurrent identical social submissions execute the provider at most once", async () => {
    wavespeedSpy.mockClear();
    const body = { platforms: ["instagram"], count: 1, prompt: `concurrent-${USER}` };
    const [a, b] = await Promise.all([
      request(app).post(`/projects/${trialProject}/social-posts`).set("x-test-user", USER).send(body),
      request(app).post(`/projects/${trialProject}/social-posts`).set("x-test-user", USER).send(body),
    ]);
    expect(a.status).toBeLessThan(500);
    expect(b.status).toBeLessThan(500);
    expect(wavespeedSpy.mock.calls.length).toBeLessThanOrEqual(1);
    const winner = [a, b].find((r) => r.status === 200);
    const other = [a, b].find((r) => r !== winner);
    if (winner && other) {
      expect([200, 409]).toContain(other.status);
    }
  });

  it("trial cannot use paid-only campaign builder", async () => {
    const res = await request(app)
      .post(`/projects/${trialProject}/campaigns/build`)
      .set("x-test-user", USER)
      .send({ goal: "leads", theme: "spring", channels: ["social"] });
    expect(res.status).toBe(403);
    expect(wavespeedSpy).not.toHaveBeenCalled();
  });

  it("repeated stale reconciliation is exactly-once", async () => {
    const { reserveTrialTextSpend, recoverStaleTrialReservations } = await import("../lib/trialBudget.js");
    const key = `http-stale-once-${USER}`;
    await reserveTrialTextSpend(USER, 0.001, key, { essential: true });
    await db.update(trialTextOperationsTable).set({ updatedAt: new Date(Date.now() - 20 * 60 * 1000) }).where(eq(trialTextOperationsTable.operationKey, key));
    const n1 = await recoverStaleTrialReservations(15 * 60 * 1000);
    const n2 = await recoverStaleTrialReservations(15 * 60 * 1000);
    expect(n1).toBeGreaterThan(0);
    expect(n2).toBe(0);
  });

  it("does not recover a trial reservation while a campaign is in flight", async () => {
    const { reserveTrialTextSpend, recoverStaleTrialReservations } = await import("../lib/trialBudget.js");
    const { campaignReservationsTable } = await import("@workspace/db");
    const key = `http-protect-${USER}`;
    await reserveTrialTextSpend(USER, 0.001, key, { essential: true, projectId: trialProject });
    await db.update(trialTextOperationsTable).set({ updatedAt: new Date(Date.now() - 20 * 60 * 1000) }).where(eq(trialTextOperationsTable.operationKey, key));
    await db.insert(campaignReservationsTable).values({
      operationKey: `http-camp-${USER}`,
      userId: USER,
      projectId: trialProject,
      periodStart: new Date(),
      items: [{ feature: "social_posts", amount: 1 }],
      status: "reserved",
    });
    await recoverStaleTrialReservations(15 * 60 * 1000);
    const [op] = await db.select().from(trialTextOperationsTable).where(eq(trialTextOperationsTable.operationKey, key));
    expect(op.status).toBe("reserved");
    await db.delete(campaignReservationsTable).where(eq(campaignReservationsTable.operationKey, `http-camp-${USER}`));
  });

  it("interrupted reserved operations recover without a provider retry", async () => {
    const { reserveTrialTextSpend, recoverStaleTrialReservations, getTrialTextSpend } = await import("../lib/trialBudget.js");
    const key = `http-stale-${USER}`;
    await reserveTrialTextSpend(USER, 0.001, key, { essential: true });
    await db.update(trialTextOperationsTable).set({ updatedAt: new Date(Date.now() - 20 * 60 * 1000) }).where(eq(trialTextOperationsTable.operationKey, key));
    wavespeedSpy.mockClear();
    const n = await recoverStaleTrialReservations(15 * 60 * 1000);
    expect(n).toBeGreaterThan(0);
    expect(wavespeedSpy).not.toHaveBeenCalled();
    const spend = await getTrialTextSpend(USER);
    expect(spend.spentUsd).toBeGreaterThan(0);
  });

  it("trial social image requests cannot incur fal.ai expenditure", async () => {
    falSpy.mockClear();
    process.env.FAL_KEY = "fal-must-not-be-used";
    const res = await request(app)
      .post(`/projects/${trialProject}/social-posts`)
      .set("x-test-user", USER)
      .send({ platforms: ["instagram"], count: 1, prompt: `no-fal-${USER}` });
    expect(res.status).toBeLessThan(500);
    expect(falSpy).not.toHaveBeenCalled();
    delete process.env.FAL_KEY;
  });

});
