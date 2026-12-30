import express, { type NextFunction, type Request, type Response } from "express";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { describe, it, expect, vi, afterAll } from "vitest";
import { eq } from "drizzle-orm";
import { db, usersTable, projectsTable } from "@workspace/db";
import { runWithGenerationContext } from "../lib/generationContext.js";
import {
  normalizeOutputLanguage,
  outputLanguageDirective,
  resolveProjectOutputLanguage,
  appendOutputLanguage,
} from "../lib/outputLanguage.js";
import { extractStudioCommercialText } from "../lib/studioOverlay.js";

const { transport } = vi.hoisted(() => ({ transport: vi.fn() }));
vi.mock("../lib/textProviders.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/textProviders.js")>()),
  callGeminiRaw: transport,
  callQwenRaw: transport,
  callWavespeedRaw: transport,
}));
vi.mock("../lib/platformCredits.js", () => ({ deductPlatformCredits: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../lib/supabaseAuth.js", () => ({
  getAuth: (req: Request) => ({ userId: req.header("x-user") ?? null, sessionClaims: {} }),
}));

import projectsRouter from "../routes/projects.js";
import { runTextModel } from "../lib/aiJson.js";

const userIds: string[] = [];
async function fixture(opts: { plan?: string; outputLanguage?: string | null; detectedLocale?: string | null } = {}) {
  const id = `__lang_${randomUUID().slice(0, 8)}__`;
  userIds.push(id);
  const plan = opts.plan ?? "get-going";
  await db.insert(usersTable).values({
    id, email: `${id}@invalid.test`, plan, subscriptionStatus: plan === "trial" ? "trial" : "active",
    trialEndsAt: plan === "trial" ? new Date(Date.now() + 7 * 86400_000) : null,
  });
  const [p] = await db.insert(projectsTable).values({
    name: "Proyecto Prueba", ownerId: id, status: "active", plan,
    outputLanguage: opts.outputLanguage ?? null,
    detectedLocale: opts.detectedLocale ?? null,
  }).returning();
  return { userId: id, projectId: p!.id };
}

function app() {
  const a = express();
  a.use(express.json());
  a.use((req: Request, _res: Response, next: NextFunction) => {
    Object.assign(req, { log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } });
    next();
  });
  a.use(projectsRouter);
  return a;
}
const http = app();

afterAll(async () => {
  await db.delete(projectsTable).where(eq(projectsTable.ownerId, userIds[0] ?? "__none__"));
  for (const id of userIds) {
    await db.delete(projectsTable).where(eq(projectsTable.ownerId, id));
    await db.delete(usersTable).where(eq(usersTable.id, id));
  }
});

describe("Output language normalization and directives", () => {
  it("accepts all five supported languages, resets and rejects unsupported", () => {
    expect(normalizeOutputLanguage("")).toBe("en");
    expect(normalizeOutputLanguage("en")).toBe("en");
    expect(normalizeOutputLanguage("es-MX")).toBe("es-MX");
    expect(normalizeOutputLanguage("de-DE")).toBe("de-DE");
    expect(normalizeOutputLanguage("fr-FR")).toBe("fr-FR");
    expect(normalizeOutputLanguage("pt-BR")).toBe("pt-BR");
    expect(normalizeOutputLanguage("xx-YY")).toBeUndefined();
    expect(normalizeOutputLanguage(42)).toBeUndefined();
  });

  it("emits strict regional directives for each non-English language and none for English", () => {
    expect(outputLanguageDirective("en")).toBe("");
    expect(outputLanguageDirective("es-MX")).toContain("Mexican Spanish");
    expect(outputLanguageDirective("es-MX")).toContain("do not infer the business's location");
    expect(outputLanguageDirective("de-DE")).toContain("German (Germany)");
    expect(outputLanguageDirective("fr-FR")).toContain("French (France)");
    expect(outputLanguageDirective("pt-BR")).toContain("Brazilian Portuguese");
    expect(outputLanguageDirective("pt-BR")).toContain("not European Portuguese");
    const once = appendOutputLanguage("BASE", "es-MX");
    expect(appendOutputLanguage(once, "es-MX")).toBe(once); // idempotent
  });
});

describe("Persistent project output language", () => {
  it("persists via PATCH, isolates projects, validates input, and supports reset", async () => {
    const a = await fixture();
    const b = await fixture();
    await request(http).patch(`/projects/${a.projectId}/output-language`).set("x-user", a.userId)
      .send({ outputLanguage: "es-MX" }).expect(200);
    expect(await resolveProjectOutputLanguage(a.projectId)).toBe("es-MX");
    expect(await resolveProjectOutputLanguage(b.projectId)).toBe("en"); // project isolation

    await request(http).patch(`/projects/${b.projectId}/output-language`).set("x-user", b.userId)
      .send({ outputLanguage: "pt-BR" }).expect(200);
    expect(await resolveProjectOutputLanguage(a.projectId)).toBe("es-MX");
    expect(await resolveProjectOutputLanguage(b.projectId)).toBe("pt-BR");

    await request(http).patch(`/projects/${a.projectId}/output-language`).set("x-user", a.userId)
      .send({ outputLanguage: "xx-YY" }).expect(400);
    expect(await resolveProjectOutputLanguage(a.projectId)).toBe("es-MX");

    // Persistence survives across fresh repository reads (DB-backed, not request state).
    const [row] = await db.select().from(projectsTable).where(eq(projectsTable.id, a.projectId));
    expect(row.outputLanguage).toBe("es-MX");

    await request(http).patch(`/projects/${a.projectId}/output-language`).set("x-user", a.userId)
      .send({ outputLanguage: "" }).expect(200);
    expect(await resolveProjectOutputLanguage(a.projectId)).toBe("en");
  });

  it("keeps backward compatibility with previously detected locales when no preference is set", async () => {
    const f = await fixture({ detectedLocale: "fr-FR" });
    expect(await resolveProjectOutputLanguage(f.projectId)).toBe("fr-FR");
    const explicit = await fixture({ detectedLocale: "fr-FR", outputLanguage: "de-DE" });
    expect(await resolveProjectOutputLanguage(explicit.projectId)).toBe("de-DE");
  });
});

describe("Central provider-bound language instruction (runTextModel)", () => {
  const rawResult = { text: "{}", truncatedAtTokenLimit: false, provider: "gemini", model: "fixture", inputTokens: 1, outputTokens: 1, latencyMs: 1 };
  async function callModel(projectId: number, userId: string, plan: string, explicitLocale?: string) {
    transport.mockClear();
    transport.mockResolvedValueOnce(rawResult);
    await new Promise<void>((resolve, reject) => {
      runWithGenerationContext({ userId, plan, purpose: "customer", projectId }, () => {
        runTextModel<Record<string, unknown>>({
          tier: "standard" as never,
          geminiModel: "gemini-2.5-flash",
          geminiCostPerInputToken: 0.000001,
          geminiCostPerOutputToken: 0.000001,
          system: "You are a marketing assistant.",
          prompt: "Describe the business.",
          thinkingLevel: "minimal",
          label: "lang-test",
          locale: explicitLocale,
        }).then(() => resolve()).catch(reject);
      });
    });
    return JSON.stringify(transport.mock.calls[0]);
  }

  it("injects the persistent project language into every model call", async () => {
    const mx = await fixture({ outputLanguage: "es-MX" });
    const call = await callModel(mx.projectId, mx.userId, "get-going");
    expect(call).toContain("OUTPUT LANGUAGE (NON-NEGOTIABLE)");
    expect(call).toContain("Spanish (Mexico)");
    expect(call).toContain("do not infer the business");
  });

  it("covers German, French and Brazilian Portuguese projects", async () => {
    for (const [lang, needle] of [["de-DE", "German (Germany)"], ["fr-FR", "French (France)"], ["pt-BR", "Brazilian Portuguese"]] as const) {
      const f = await fixture({ outputLanguage: lang });
      const call = await callModel(f.projectId, f.userId, "get-going");
      expect(call).toContain(needle);
    }
  });

  it("respects an explicit per-generation override without changing the persistent preference", async () => {
    const mx = await fixture({ outputLanguage: "es-MX" });
    const call = await callModel(mx.projectId, mx.userId, "get-going", "de-DE");
    expect(call).toContain("German (Germany)");
    expect(call).not.toContain("OUTPUT LANGUAGE (NON-NEGOTIABLE): Produce ALL customer-facing generated content in Spanish");
    expect(await resolveProjectOutputLanguage(mx.projectId)).toBe("es-MX");
  });

  it("leaves English projects without any language directive (existing behaviour unchanged)", async () => {
    const en = await fixture();
    const call = await callModel(en.projectId, en.userId, "get-going");
    expect(call).not.toContain("OUTPUT LANGUAGE (NON-NEGOTIABLE)");
  });

  const spanishPayload = {
    text: JSON.stringify({
      posts: [{
        caption:
          "Impulsamos el desarrollo regional de México. En PEMEX, la distribución de combustible no es solo logística; " +
          "es la garantía de que las familias, los agricultores y los comercios de todo el país cuenten con la energía necesaria.",
      }],
    }),
    truncatedAtTokenLimit: false,
    provider: "gemini",
    model: "fixture",
    inputTokens: 1,
    outputTokens: 1,
    latencyMs: 1,
  };
  const englishPayload = {
    text: JSON.stringify({
      posts: [{
        caption:
          "We power Mexico's regional development. At PEMEX, fuel distribution is more than logistics; " +
          "it is the guarantee that families, farmers and businesses across the country have the energy they need.",
      }],
    }),
    truncatedAtTokenLimit: false,
    provider: "gemini",
    model: "fixture",
    inputTokens: 1,
    outputTokens: 1,
    latencyMs: 1,
  };

  it("correctively regenerates English output when the model echoes Spanish from the project grounding", async () => {
    const mx = await fixture({ outputLanguage: "es-MX" });
    transport.mockClear();
    transport.mockResolvedValueOnce(spanishPayload).mockResolvedValueOnce(englishPayload);
    const outcome = await new Promise<{ data: { posts: Array<{ caption: string }> } }>((resolve, reject) => {
      runWithGenerationContext({ userId: mx.userId, plan: "get-going", purpose: "customer", projectId: mx.projectId }, () => {
        runTextModel<{ posts: Array<{ caption: string }> }>({
          tier: "standard" as never,
          geminiModel: "gemini-2.5-flash",
          geminiCostPerInputToken: 0.000001,
          geminiCostPerOutputToken: 0.000001,
          system: "You are a marketing assistant. Respond with JSON.",
          prompt: "Describe the business.",
          thinkingLevel: "minimal",
          label: "social-posts",
          locale: "en",
        }).then(resolve).catch(reject);
      });
    });
    expect(transport).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(transport.mock.calls[0])).not.toContain("OUTPUT LANGUAGE (NON-NEGOTIABLE)");
    expect(JSON.stringify(transport.mock.calls[1])).toContain("English (en)");
    expect(outcome.data.posts[0]!.caption).toContain("We power Mexico");
    expect(await resolveProjectOutputLanguage(mx.projectId)).toBe("es-MX");
  });

  it("rejects English output when the single corrective retry still returns Spanish", async () => {
    const mx = await fixture({ outputLanguage: "es-MX" });
    transport.mockClear();
    transport.mockResolvedValue(spanishPayload);
    await expect(new Promise<void>((resolve, reject) => {
      runWithGenerationContext({ userId: mx.userId, plan: "get-going", purpose: "customer", projectId: mx.projectId }, () => {
        runTextModel<{ posts: Array<{ caption: string }> }>({
          tier: "standard" as never,
          geminiModel: "gemini-2.5-flash",
          geminiCostPerInputToken: 0.000001,
          geminiCostPerOutputToken: 0.000001,
          system: "You are a marketing assistant. Respond with JSON.",
          prompt: "Describe the business.",
          thinkingLevel: "minimal",
          label: "social-posts",
          locale: "en",
        }).then(() => resolve()).catch(reject);
      });
    })).rejects.toThrow();
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("resolves the persistent language for Trial accounts as well as paid accounts", async () => {
    const trial = await fixture({ plan: "trial", outputLanguage: "fr-FR" });
    const { resolveEffectiveOutputLanguage } = await import("../lib/outputLanguage.js");
    const resolved = await new Promise<string>((resolve, reject) => {
      runWithGenerationContext({ userId: trial.userId, plan: "trial", purpose: "customer", projectId: trial.projectId }, () => {
        resolveEffectiveOutputLanguage().then(resolve).catch(reject);
      });
    });
    expect(resolved).toBe("fr-FR");
    expect(outputLanguageDirective("fr-FR")).toContain("French (France)");
  });
});

describe("Creative Image Studio localization", () => {
  it("uses the localized neutral CTA only when a CTA is requested without wording; preserves explicit quoted Spanish", () => {
    const noWording = extractStudioCommercialText("Banner con botón de llamada a la acción", null, {}, { defaultCta: "Conoce Más" });
    expect(noWording.cta).toBe("Conoce Más");
    const explicit = extractStudioCommercialText(
      "Creativo promocional: botón 'REGÍSTRATE GRATIS HOY', marca 'QUANTIVARIAN', sitio 'ng.quantivarian.com'",
      null, {}, { defaultCta: "Conoce Más" },
    );
    expect(explicit.cta).toBe("REGÍSTRATE GRATIS HOY"); // exact accents and capitalisation
    expect(explicit.businessName).toBe("QUANTIVARIAN");
    expect(explicit.website).toBe("ng.quantivarian.com");
  });
});
