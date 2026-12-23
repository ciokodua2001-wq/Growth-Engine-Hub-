import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { db, adCreativesTable, businessAnalysisTable, contentTable, planUsageTable, projectsTable, usersTable } from "@workspace/db";
import { runWithGenerationContext } from "../lib/generationContext.js";

const { transport } = vi.hoisted(() => ({ transport: vi.fn() }));
vi.mock("../lib/textProviders.js", async importOriginal => ({
  ...await importOriginal<typeof import("../lib/textProviders.js")>(),
  callGeminiRaw: transport, callQwenRaw: transport, callWavespeedRaw: transport,
}));
vi.mock("../lib/platformCredits.js", () => ({ deductPlatformCredits: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../lib/supabaseAuth.js", () => ({ getAuth: (req: express.Request) => ({ userId: req.get("x-fixture-user") }) }));
vi.mock("@workspace/integrations-google-genai/image", () => ({ generateImageBuffer: vi.fn() }));
vi.mock("resend", () => ({ Resend: class {} }));
import router from "../routes/content.js";

const fixtures = [
  { name: "Harbor Sleep", product: "guest airbeds", audience: "holiday hosts" },
  { name: "Kiln Valley", product: "ceramic glazing courses", audience: "student potters" },
  { name: "Orchard Relay", product: "soil moisture sensors", audience: "apple growers" },
].map(f => ({ ...f, user: `content_fixture_${randomUUID()}`, id: 0 }));
const app = express().use(express.json(), (req: express.Request, _res: express.Response, next: express.NextFunction) => {
  Object.assign(req, { log: { info() {}, warn() {}, error() {} } });
  runWithGenerationContext({ userId: req.get("x-fixture-user")!, plan: "get-going", purpose: "customer" }, next);
}, router);
const fixture = fixtures[0]!;
function call(f: typeof fixture, path: string, payload: object, key: string = randomUUID()) {
  return request(app).post(`/projects/${f.id}/${path}`).set("x-fixture-user", f.user).set("Idempotency-Key", key).send(payload);
}
async function usage(f: typeof fixture, feature: string) {
  return (await db.select().from(planUsageTable).where(and(eq(planUsageTable.userId, f.user), eq(planUsageTable.feature, feature))))[0]?.count ?? 0;
}
function raw(text: string, truncatedAtTokenLimit = false) {
  return { text, truncatedAtTokenLimit, provider: "gemini", model: "fixture", inputTokens: 1, outputTokens: 1, latencyMs: 1 };
}
const whitepaper = { type: "whitepaper", count: 1, prompt: "Discuss foldaway storage", targetLocale: "de-DE" };
const body = ["Zusammenfassung", "Ausgangslage", "Praxis", "Empfehlungen"].map(h =>
  `## ${h}\n${(`Harbor Sleep bietet guest airbeds für holiday hosts mit wenig Stauraum. `).repeat(15)}`).join("\n") + "\n```text\nBeispiel\n```";
const complete = { title: "Harbor Sleep: Platz für Gäste", body, metaDescription: "Ratgeber für flexible Gästebetten", seoKeywords: "Gästebett Stauraum", hookStrength: 70, conversionPotential: 70, engagementPotential: 70, viralPotential: 70 };

beforeAll(async () => {
  vi.stubEnv("ACTIVE_TEXT_PROVIDER", "gemini");
  for (const f of fixtures) {
    await db.insert(usersTable).values({ id: f.user, email: `${f.user}@invalid.test`, plan: "get-going", subscriptionStatus: "active" });
    const [p] = await db.insert(projectsTable).values({ name: f.name, ownerId: f.user, status: "active", plan: "get-going" }).returning();
    f.id = p!.id;
    await db.insert(businessAnalysisTable).values({ projectId: f.id, status: "complete", businessSummary: `${f.name} offers ${f.product}`, products: f.product, targetCustomers: f.audience, brandVoice: "practical" });
  }
});
afterAll(async () => {
  const ids = fixtures.map(f => f.user);
  await db.delete(planUsageTable).where(inArray(planUsageTable.userId, ids));
  await db.delete(projectsTable).where(inArray(projectsTable.id, fixtures.map(f => f.id)));
  await db.delete(usersTable).where(inArray(usersTable.id, ids));
  vi.unstubAllEnvs();
});

describe("customer content HTTP with mocked transports", () => {
  it("grounds, persists and isolates ads for three different businesses and replays without spending again", async () => {
    for (const f of fixtures) {
      transport.mockImplementationOnce(async (...args: unknown[]) => {
        expect(JSON.stringify(args)).toContain(f.name);
        expect(JSON.stringify(args)).toContain(f.product);
        expect(JSON.stringify(args)).toContain(f.audience);
        return raw(JSON.stringify({ ads: [{ headline: `${f.name}: ${f.product}`, description: `Designed for ${f.audience}`, cta: "Learn more", type: "image" }] }));
      });
      const key = randomUUID();
      const data = { platform: "Meta", count: 1 };
      const result = await call(f, "ads", data, key).expect(200);
      expect(result.body[0]).toMatchObject({ headline: `${f.name}: ${f.product}`, description: `Designed for ${f.audience}`, hookStrength: null });
      expect((await call(f, "ads", data, key).expect(200)).body).toEqual(result.body);
      expect(await usage(f, "ads")).toBe(1);
      expect((await db.select().from(adCreativesTable).where(eq(adCreativesTable.projectId, f.id))).length).toBe(1);
      const foreign = fixtures.find(other => other !== f)!;
      expect((await request(app).get(`/projects/${f.id}/ads`).set("x-fixture-user", foreign.user)).status).toBe(404);
    }
  });
  it("restores failed ad reservations and does not regenerate on replay", async () => {
    transport.mockResolvedValueOnce(raw('{"ads":[]}'));
    const start = await usage(fixture, "ads");
    const key = randomUUID();
    const args = { platform: "Google", count: 1 };
    expect((await call(fixture, "ads", args, key).expect(502)).body.code).toBe("AD_RESERVATION_RELEASED");
    await call(fixture, "ads", args, key).expect(409);
    expect(await usage(fixture, "ads")).toBe(start);
  });
  it("accepts a complete localized whitepaper with embedded Markdown and saves it exactly", async () => {
    transport.mockImplementationOnce(async (...args: unknown[]) => {
      expect(JSON.stringify(args)).toMatch(/German|de-DE/i);
      expect(JSON.stringify(args)).toContain(whitepaper.prompt);
      expect(JSON.stringify(args)).toContain(fixture.name);
      return raw(JSON.stringify({ pieces: [complete] }));
    });
    const result = await call(fixture, "content", whitepaper).expect(200);
    expect(result.body[0].body).toBe(body);
    expect((await db.select().from(contentTable).where(eq(contentTable.id, result.body[0].id)))[0]?.body).toBe(body);
    expect(await usage(fixture, "long_form_content")).toBe(1);
  });
  it.each([
    ["malformed JSON", raw("not JSON")],
    ["truncated response", raw('{"pieces":[', true)],
    ["missing sections", raw(JSON.stringify({ pieces: [{ ...complete, body: "## Short" }] }))],
    ["failed persistence", raw(JSON.stringify({ pieces: [{ ...complete, title: "Invalid\\0title".replace("\\0", "\0") }] }))],
  ])("does not save or consume quota on %s", async (_label, response) => {
    const start = await usage(fixture, "long_form_content");
    const count = (await db.select().from(contentTable).where(eq(contentTable.projectId, fixture.id))).length;
    transport.mockResolvedValueOnce(response);
    await call(fixture, "content", whitepaper).expect(502);
    expect(await usage(fixture, "long_form_content")).toBe(start);
    expect((await db.select().from(contentTable).where(eq(contentTable.projectId, fixture.id))).length).toBe(count);
  });
  it("requires analysis before quota or provider execution", async () => {
    const f = fixtures[2]!;
    await db.update(businessAnalysisTable).set({ status: "pending" }).where(eq(businessAnalysisTable.projectId, f.id));
    const calls = transport.mock.calls.length;
    const start = await usage(f, "ads");
    await call(f, "ads", { platform: "Meta", count: 1 }).expect(409);
    await call(f, "content", whitepaper).expect(409);
    expect(transport.mock.calls.length).toBe(calls);
    expect(await usage(f, "ads")).toBe(start);
  });
});
