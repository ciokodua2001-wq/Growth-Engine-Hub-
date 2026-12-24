import { describe, it, expect, afterAll, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db, usersTable, projectsTable, videosTable } from "@workspace/db";
import { buildGrokGenerationRequest, GROK_VIDEO_MODEL } from "../lib/grokRequest.js";
import { GrokCommercialRenderer } from "../lib/grokRenderer.js";
import { buildPerShotRenderJobs, resolveVideoOutputLanguage } from "../lib/videoRenderPipeline.js";

const userIds: string[] = [];
async function fixture(outputLanguage: string | null, detectedLocale: string | null = null) {
  const id = `__vidlang_${randomUUID().slice(0, 8)}__`;
  userIds.push(id);
  await db.insert(usersTable).values({ id, email: `${id}@invalid.test`, plan: "agency", subscriptionStatus: "active" });
  const [p] = await db.insert(projectsTable).values({ name: "PEMEX Refinación", ownerId: id, status: "active", plan: "agency", outputLanguage, detectedLocale }).returning();
  return { userId: id, projectId: p!.id };
}
afterAll(async () => {
  for (const id of userIds) {
    await db.delete(projectsTable).where(eq(projectsTable.ownerId, id));
    await db.delete(usersTable).where(eq(usersTable.id, id));
  }
});

const pemexPlan = JSON.stringify({
  visualStyle: "Warm cinematic documentary look",
  shots: [{ shotNumber: 1, duration: 12, environment: "Refinería al atardecer", subjectAction: "Operadora con casco revisa válvulas", dialogue: "Descubre nuevas oportunidades con PEMEX. Regístrate gratis hoy en www.pemex.com" }],
});
const pemexScript = "Descubre nuevas oportunidades con PEMEX. Regístrate gratis hoy en www.pemex.com";

function job(overrides: Record<string, unknown> = {}) {
  return {
    videoId: 1, resolution: "1080p" as const, aspectRatio: "16:9" as const, captionsEnabled: false,
    script: pemexScript, storyboard: null, cinematicPlan: pemexPlan,
    durationSec: 12, totalDurationSec: 12, segmentStartSec: 0, segmentIndex: 1, segmentCount: 1,
    outputLanguage: "es-MX", ...overrides,
  };
}

describe("Grok Imagine 1.5 Lite provider-bound language payload", () => {
  it("PEMEX reference (es-MX): native audio receives explicit Mexican Spanish, pronunciation and verbatim dialogue rules", () => {
    const req = buildGrokGenerationRequest(job());
    expect(req.model).toBe(GROK_VIDEO_MODEL);
    expect(req.model).toBe("grok-imagine-video-1.5-lite");
    expect(req.generate_audio).toBe(true);
    expect(req.prompt).toContain("SPOKEN LANGUAGE (NON-NEGOTIABLE)");
    expect(req.prompt).toContain("Spanish (Mexico) (es-MX)");
    expect(req.prompt).toContain("authentic regional pronunciation");
    expect(req.prompt).toContain("Mexican Spanish");
    expect(req.prompt).toContain("Never substitute English");
    // Approved dialogue reproduced verbatim, including accents and punctuation
    expect(req.prompt).toContain(pemexScript);
    // Authoritative commercial facts preserved
    expect(req.prompt).toContain("PEMEX");
    expect(req.prompt).toContain("www.pemex.com");
    // Verbose/noise never spoken; no captions
    expect(req.prompt).toContain("The only intelligible speech allowed is this exact approved dialogue");
    expect(req.prompt).toContain("never subtitle or caption the dialogue");
    // Language rule is compact: sentence present once, prompt remains within the
    // existing prompt envelope (baseline visual rules dominate the length).
    expect(req.prompt.split("SPOKEN LANGUAGE (NON-NEGOTIABLE)").length - 1).toBe(1);
  });

  it("all five supported languages emit the correct regional spoken-language rules; English stays unchanged", () => {
    const expectations: Array<[string, string[]]> = [
      ["en", []],
      ["es-MX", ["Spanish (Mexico) (es-MX)", "Mexican Spanish", "not Spain"]],
      ["de-DE", ["German (Germany) (de-DE)", "standard German as used in Germany", "Sie"]],
      ["fr-FR", ["French (France) (fr-FR)", "standard French as used in France", "vous"]],
      ["pt-BR", ["Portuguese (Brazil) (pt-BR)", "Brazilian Portuguese", "not European Portuguese"]],
    ];
    for (const [lang, needles] of expectations) {
      const req = buildGrokGenerationRequest(job({ outputLanguage: lang }));
      if (lang === "en") {
        expect(req.prompt).not.toContain("SPOKEN LANGUAGE (NON-NEGOTIABLE)");
      } else {
        expect(req.prompt).toContain("SPOKEN LANGUAGE (NON-NEGOTIABLE)");
        for (const n of needles) expect(req.prompt).toContain(n);
      }
    }
  });

  it("no-dialogue non-English commercials still forbid English speech substitution", () => {
    const req = buildGrokGenerationRequest(job({ script: "", cinematicPlan: JSON.stringify({ shots: [{ shotNumber: 1, duration: 10, environment: "Playa al amanecer" }] }), outputLanguage: "pt-BR" }));
    expect(req.prompt).toContain("Absolutely no intelligible speech");
    expect(req.prompt).toContain("Portuguese (Brazil) (pt-BR)");
    expect(req.prompt).toContain("Never substitute English");
    expect(req.generate_audio).toBe(true);
  });

  it("multi-shot decomposition copies the resolved language onto every Grok render job", () => {
    const plan = JSON.stringify({ visualStyle: "x", shots: [
      { shotNumber: 1, duration: 5, dialogue: "Descubre nuevas oportunidades con PEMEX." },
      { shotNumber: 2, duration: 5, dialogue: "Regístrate gratis hoy en www.pemex.com" },
    ] });
    const jobs = buildPerShotRenderJobs({ videoId: 9, resolution: "1080p", aspectRatio: "16:9", script: pemexScript, cinematicPlan: plan, outputLanguage: "es-MX" });
    expect(jobs.length).toBe(2);
    for (const j of jobs) expect(j.outputLanguage).toBe("es-MX");
    const prompts = jobs.map((j) => buildGrokGenerationRequest(j).prompt);
    for (const prompt of prompts) expect(prompt).toContain("Spanish (Mexico) (es-MX)");
    expect(prompts.join(" ")).toContain("PEMEX");
    expect(prompts.join(" ")).toContain("Regístrate gratis hoy en www.pemex.com");
  });

  it("final HTTP payload sent to xAI carries the language instructions (mocked fetch, no paid call)", async () => {
    vi.stubEnv("GROK_VIDEO_ENABLED", "true");
    vi.stubEnv("GROWTHFORGE_GROK_API_KEY", "test-key");
    vi.stubEnv("DEFAULT_OBJECT_STORAGE_BUCKET_ID", "test-bucket");
    vi.stubEnv("OBJECT_STORAGE_ENDPOINT", "https://storage.test");
    vi.stubEnv("OBJECT_STORAGE_REGION", "us-east-1");
    vi.stubEnv("OBJECT_STORAGE_ACCESS_KEY_ID", "x");
    vi.stubEnv("OBJECT_STORAGE_SECRET_ACCESS_KEY", "y");
    const captured: Array<{ url: string; body: unknown }> = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/videos/generations")) {
        captured.push({ url, body: JSON.parse(String(init?.body ?? "{}")) });
        return new Response(JSON.stringify({ request_id: "req_mock_1" }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.includes("/videos/req_mock_1")) {
        return new Response(JSON.stringify({ status: "done", video: { url: "https://vidgen.x.ai/mock.mp4" } }), { status: 200, headers: { "content-type": "application/json" } });
      }
      // video download
      const bytes = new Uint8Array([1, 2, 3, 4]);
      return new Response(bytes, { status: 200, headers: { "content-type": "video/mp4", "content-length": "4" } });
    }) as unknown as typeof fetch;
    const renderer = new GrokCommercialRenderer({
      fetch: fakeFetch, sleep: async () => {}, save: async () => {}, signUrl: async () => "https://storage.test/mock.mp4",
      normalizeFrame: async (b) => b, assemble: async () => Buffer.from([1]), pollIntervalMs: 1, maxPolls: 1,
    });
    const result = await renderer.render(job());
    expect(result.videoUrl.startsWith("grok-object://test-bucket/")).toBe(true);
    expect(captured.length).toBe(1);
    const body = captured[0]!.body as { model: string; generate_audio: boolean; prompt: string; duration: number; aspect_ratio: string };
    expect(body.model).toBe("grok-imagine-video-1.5-lite");
    expect(body.generate_audio).toBe(true);
    expect(body.duration).toBe(12);
    expect(body.aspect_ratio).toBe("16:9");
    expect(body.prompt).toContain("Spanish (Mexico) (es-MX)");
    expect(body.prompt).toContain("Mexican Spanish");
    expect(body.prompt).toContain(pemexScript);
    expect(body.prompt).toContain("www.pemex.com");
    vi.unstubAllEnvs();
  });
});

describe("Async job language persistence", () => {
  it("video snapshot retains the language after the project preference later changes", async () => {
    const f = await fixture("es-MX");
    const [v] = await db.insert(videosTable).values({ projectId: f.projectId, title: "PEMEX promo", type: "promo", status: "complete", outputLanguage: "es-MX", duration: 12 }).returning();
    // Customer later switches the project to German before the async render runs.
    await db.update(projectsTable).set({ outputLanguage: "de-DE" }).where(eq(projectsTable.id, f.projectId));
    expect(await resolveVideoOutputLanguage({ projectId: f.projectId, outputLanguage: v!.outputLanguage })).toBe("es-MX");
  });

  it("legacy videos without a snapshot resolve the project's persistent language (or detected fallback)", async () => {
    const mx = await fixture("es-MX");
    const [v1] = await db.insert(videosTable).values({ projectId: mx.projectId, title: "Legacy", type: "promo", status: "complete", duration: 12 }).returning();
    expect(await resolveVideoOutputLanguage({ projectId: mx.projectId, outputLanguage: v1!.outputLanguage })).toBe("es-MX");
    const legacy = await fixture(null, "fr-FR");
    const [v2] = await db.insert(videosTable).values({ projectId: legacy.projectId, title: "Legacy FR", type: "promo", status: "complete", duration: 12 }).returning();
    expect(await resolveVideoOutputLanguage({ projectId: legacy.projectId, outputLanguage: v2!.outputLanguage })).toBe("fr-FR");
    const en = await fixture(null);
    expect(await resolveVideoOutputLanguage({ projectId: en.projectId, outputLanguage: null })).toBe("en");
  });
});
