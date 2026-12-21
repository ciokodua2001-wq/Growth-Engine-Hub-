/**
 * Authenticated multi-tier customer acceptance (trial / starter / get-going / growth).
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import express, { type Request, type Response, type NextFunction } from "express";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { runWithGenerationContext } from "../lib/generationContext.js";
import {
  db,
  usersTable,
  projectsTable,
  businessAnalysisTable,
  socialPostsTable,
  emailCampaignsTable,
  adCreativesTable,
  campaignsTable,
  campaignReservationsTable,
} from "@workspace/db";

const SUITE = randomUUID().slice(0, 8);
const trialUser = `__tier_t_${SUITE}__`;
const starterUser = `__tier_s_${SUITE}__`;
const goingUser = `__tier_g_${SUITE}__`;
const growthUser = `__tier_h_${SUITE}__`;

vi.mock("../lib/supabaseAuth.js", () => ({
  getAuth: (req: { headers: Record<string, unknown> }) => ({
    userId: (req.headers["x-test-user"] as string) ?? null,
    sessionClaims: {},
  }),
}));

function mockPayload(blob: string) {
  if (/senior social media copywriter/i.test(blob)) {
    return JSON.stringify({
      posts: Array.from({ length: 4 }, (_, i) => ({
        platform: "instagram",
        caption: `post ${i + 1}`,
        hashtags: "#coffee",
        cta: "visit",
        imagePrompt: "latte",
      })),
    });
  }
  if (/senior email marketing copywriter/i.test(blob)) {
    return JSON.stringify({ subject: "Hello", previewText: "hi", body: "body" });
  }
  if (/senior performance ad copywriter/i.test(blob)) {
    return JSON.stringify({
      ads: Array.from({ length: 3 }, (_, i) => ({
        headline: `H${i + 1}`,
        description: "Local roast",
        cta: "Visit",
        type: "image",
        hookStrength: 80,
        conversionPotential: 70,
      })),
    });
  }
  if (/strategist and analyst/i.test(blob)) {
    return JSON.stringify({
      industry: "coffee",
      businessSummary: "A neighbourhood coffee shop.",
      products: "espresso",
      services: "catering",
      uniqueValueProposition: "local roast",
      targetCustomers: "commuters",
      idealCustomerProfile: "office workers",
      customerPainPoints: "slow mornings",
      brandVoice: "warm",
      brandPositioning: "local",
      customerBenefits: "great coffee",
      purchaseTriggers: "habit",
      marketOpportunities: "wholesale",
      growthOpportunities: "subscriptions",
    });
  }
  return JSON.stringify({ ok: true });
}

const geminiSpy = vi.fn(async (_model: string, args: { system?: string; prompt?: string } = {}) => ({
  provider: "google-genai",
  model: "gemini-2.0-flash",
  text: mockPayload(`${args?.system ?? ""} ${args?.prompt ?? ""}`),
  inputTokens: 20,
  outputTokens: 40,
  truncatedAtTokenLimit: false,
  latencyMs: 1,
}));
const wavespeedSpy = vi.fn(async (args: { system?: string; prompt?: string }) => ({
  provider: "wavespeed",
  model: "qwen/qwen3.7-flash",
  text: mockPayload(`${args?.system ?? ""} ${args?.prompt ?? ""}`),
  inputTokens: 20,
  outputTokens: 40,
  truncatedAtTokenLimit: false,
  latencyMs: 1,
}));

vi.mock("../lib/textProviders.js", () => ({
  callGeminiRaw: (...a: unknown[]) => geminiSpy(...a as [never]),
  callQwenRaw: vi.fn(async () => { throw new Error("qwen must not be called"); }),
  callWavespeedRaw: (...a: unknown[]) => wavespeedSpy(...a as [never]),
  isProviderOutageError: () => false,
}));
vi.mock("../lib/socialPostImages.js", () => ({
  generateAndUploadSocialImage: vi.fn(async () => "https://cdn.example/img.jpg"),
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
  return app;
}

const app = buildApp();
const ids: Record<string, number> = {};

async function seedUser(id: string, plan: string, status: string) {
  await db.insert(usersTable).values({
    id,
    email: `${id}@invalid.test`,
    plan,
    subscriptionStatus: status,
  }).onConflictDoNothing();
  const [proj] = await db.insert(projectsTable).values({
    name: `__tier_${plan}__`,
    ownerId: id,
    status: "active",
    plan,
  }).returning({ id: projectsTable.id });
  ids[id] = proj.id;
  await db.insert(businessAnalysisTable).values({
    projectId: proj.id,
    status: "complete",
    businessSummary: "Neighbourhood coffee shop roasting daily.",
    industry: "coffee",
    products: "espresso",
    uniqueValueProposition: "local roast",
    targetCustomers: "commuters",
  });
}

beforeAll(async () => {
  await seedUser(trialUser, "trial", "trial");
  await seedUser(starterUser, "starter", "active");
  await seedUser(goingUser, "get-going", "active");
  await seedUser(growthUser, "growth", "active");
});

afterAll(async () => {
  for (const id of [trialUser, starterUser, goingUser, growthUser]) {
    const pid = ids[id];
    if (pid) {
      await db.delete(adCreativesTable).where(eq(adCreativesTable.projectId, pid));
      await db.delete(emailCampaignsTable).where(eq(emailCampaignsTable.projectId, pid));
      await db.delete(socialPostsTable).where(eq(socialPostsTable.projectId, pid));
      await db.delete(campaignsTable).where(eq(campaignsTable.projectId, pid));
      await db.delete(campaignReservationsTable).where(eq(campaignReservationsTable.projectId, pid));
      await db.delete(businessAnalysisTable).where(eq(businessAnalysisTable.projectId, pid));
      await db.delete(projectsTable).where(eq(projectsTable.id, pid));
    }
    await db.delete(usersTable).where(eq(usersTable.id, id));
  }
});

beforeEach(() => {
  geminiSpy.mockClear();
  wavespeedSpy.mockClear();
});

describe("authenticated multi-tier acceptance", () => {
  it("trial is rejected from campaign builder", async () => {
    const res = await request(app)
      .post(`/projects/${ids[trialUser]}/campaigns/build`)
      .set("x-test-user", trialUser)
      .send({ goal: "leads", theme: "spring", channels: ["social"] });
    expect(res.status).toBe(403);
    expect(geminiSpy).not.toHaveBeenCalled();
    expect(wavespeedSpy).not.toHaveBeenCalled();
  });

  it("starter is rejected from campaign builder (Get-Going+)", async () => {
    const res = await request(app)
      .post(`/projects/${ids[starterUser]}/campaigns/build`)
      .set("x-test-user", starterUser)
      .send({ goal: "leads", theme: "spring", channels: ["social"] });
    expect(res.status).toBe(403);
  });

  it("starter can generate social posts", async () => {
    const res = await request(app)
      .post(`/projects/${ids[starterUser]}/social-posts`)
      .set("x-test-user", starterUser)
      .send({ platforms: ["instagram"], count: 1 });
    expect(res.status).toBe(200);
    expect(geminiSpy).toHaveBeenCalled();
    expect(wavespeedSpy).not.toHaveBeenCalled();
  });

  it("get-going campaign builder persists social, email and ads", async () => {
    const pid = ids[goingUser]!;
    const res = await request(app)
      .post(`/projects/${pid}/campaigns/build`)
      .set("x-test-user", goingUser)
      .send({ goal: "leads", theme: `spring-${SUITE}`, channels: ["social", "email", "ads"] });
    expect(res.status).toBe(200);
    const social = await db.select().from(socialPostsTable).where(eq(socialPostsTable.projectId, pid));
    const emails = await db.select().from(emailCampaignsTable).where(eq(emailCampaignsTable.projectId, pid));
    const ads = await db.select().from(adCreativesTable).where(eq(adCreativesTable.projectId, pid));
    const camps = await db.select().from(campaignsTable).where(eq(campaignsTable.projectId, pid));
    expect(social.length).toBeGreaterThan(0);
    expect(emails.length).toBeGreaterThan(0);
    expect(ads.length).toBeGreaterThan(0);
    expect(camps.length).toBeGreaterThan(0);
  });

  it("identical get-going campaign replay does not regenerate", async () => {
    geminiSpy.mockClear();
    const pid = ids[goingUser]!;
    const res = await request(app)
      .post(`/projects/${pid}/campaigns/build`)
      .set("x-test-user", goingUser)
      .send({ goal: "leads", theme: `spring-${SUITE}`, channels: ["social", "email", "ads"] });
    expect(res.status).toBe(200);
    expect(geminiSpy).not.toHaveBeenCalled();
  });

  it("growth campaign builder succeeds", async () => {
    const pid = ids[growthUser]!;
    const res = await request(app)
      .post(`/projects/${pid}/campaigns/build`)
      .set("x-test-user", growthUser)
      .send({ goal: "awareness", theme: `growth-${SUITE}`, channels: ["social"] });
    expect(res.status).toBe(200);
  });
});
