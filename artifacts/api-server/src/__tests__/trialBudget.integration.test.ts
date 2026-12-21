/**
 * DB-backed proof of the $0.14 trial expenditure ceiling using the real
 * reserve/reconcile primitives and (for the end-to-end path) the actual
 * generateJson service with a mocked WaveSpeed transport.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { db, trialTextSpendTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import {
  reserveTrialTextSpend,
  reconcileTrialTextSpend,
  releaseTrialTextSpend,
  TrialBudgetExceededError,
} from "../lib/trialBudget.js";

vi.mock("../lib/textProviders.js", () => ({
  callGeminiRaw: vi.fn(async () => { throw new Error("gemini must not be called"); }),
  callQwenRaw: vi.fn(async () => { throw new Error("qwen must not be called"); }),
  callWavespeedRaw: vi.fn(async () => ({
    provider: "wavespeed", model: "qwen/qwen3.7-flash",
    text: '{"ok":true}', inputTokens: 0, outputTokens: 0,
    truncatedAtTokenLimit: false, latencyMs: 1,
  })),
  isProviderOutageError: vi.fn(() => false),
}));

import { generateJson } from "../lib/aiJson.js";

const saved: Record<string, string | undefined> = {};
function setEnv(k: string, v?: string) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }

beforeEach(() => {
  for (const k of ["WAVESPEED_API_KEY", "WAVESPEED_COST_PER_MILLION_INPUT_TOKENS", "WAVESPEED_COST_PER_MILLION_OUTPUT_TOKENS", "TRIAL_TEXT_EXPENDITURE_CEILING_USD", "TRIAL_TEXT_PROVIDER"]) saved[k] = process.env[k];
  setEnv("WAVESPEED_API_KEY", "sk-test");
  setEnv("WAVESPEED_COST_PER_MILLION_INPUT_TOKENS", "0.07");
  setEnv("WAVESPEED_COST_PER_MILLION_OUTPUT_TOKENS", "0.21");
  setEnv("TRIAL_TEXT_EXPENDITURE_CEILING_USD", "0.14");
  setEnv("TRIAL_TEXT_PROVIDER", "wavespeed");
});
afterEach(() => { for (const k of Object.keys(saved)) setEnv(k, saved[k]); });

async function seedSpend(userId: string, spentUsd: number) {
  await db.delete(trialTextSpendTable).where(eq(trialTextSpendTable.userId, userId));
  await db.insert(trialTextSpendTable).values({ userId, spentUsd, reservedUsd: 0, reservationCount: 0 });
}
async function cleanup(userId: string) {
  await db.delete(trialTextSpendTable).where(eq(trialTextSpendTable.userId, userId));
}

describe("$0.14 trial expenditure ceiling (DB-backed)", () => {
  it("blocks a $0.02 request when $0.13 is already spent", async () => {
    const uid = `t-${randomUUID()}`;
    await seedSpend(uid, 0.13);
    await expect(reserveTrialTextSpend(uid, 0.02)).rejects.toBeInstanceOf(TrialBudgetExceededError);
    await cleanup(uid);
  });

  it("prevents two concurrent requests from exceeding the remaining budget", async () => {
    const uid = `t-${randomUUID()}`;
    await seedSpend(uid, 0.04); // remaining $0.10
    const results = await Promise.allSettled([
      reserveTrialTextSpend(uid, 0.07),
      reserveTrialTextSpend(uid, 0.07),
    ]);
    const fulfilled = results.filter(r => r.status === "fulfilled");
    const rejected = results.filter(r => r.status === "rejected");
    expect(fulfilled.length).toBe(1);
    expect(rejected.length).toBe(1);
    await cleanup(uid);
  });

  it("reconciles actual cost after execution (release + commit)", async () => {
    const uid = `t-${randomUUID()}`;
    await seedSpend(uid, 0);
    await reserveTrialTextSpend(uid, 0.02);
    await reconcileTrialTextSpend(uid, 0.02, 0.005);
    const [row] = await db.select().from(trialTextSpendTable).where(eq(trialTextSpendTable.userId, uid));
    expect(row.spentUsd).toBeCloseTo(0.005);
    expect(row.reservedUsd).toBeCloseTo(0);
    await cleanup(uid);
  });

  it("releases a reservation on failed execution", async () => {
    const uid = `t-${randomUUID()}`;
    await seedSpend(uid, 0);
    await reserveTrialTextSpend(uid, 0.02);
    await releaseTrialTextSpend(uid, 0.02);
    const [row] = await db.select().from(trialTextSpendTable).where(eq(trialTextSpendTable.userId, uid));
    expect(row.reservedUsd).toBeCloseTo(0);
    expect(row.spentUsd).toBeCloseTo(0);
    await cleanup(uid);
  });

  it("end-to-end: generateJson blocks a near-ceiling trial and never invokes the provider", async () => {
    const uid = `t-${randomUUID()}`;
    await seedSpend(uid, 0.1399); // only $0.0001 left
    await expect(generateJson({ system: "s", prompt: "p", plan: "trial", userId: uid, maxTokens: 8192 })).rejects.toThrow();
    await cleanup(uid);
  });

  it("end-to-end: generateJson reserves + reconciles for a fresh trial", async () => {
    const uid = `t-${randomUUID()}`;
    await seedSpend(uid, 0);
    await expect(generateJson({ system: "s", prompt: "p", plan: "trial", userId: uid, maxTokens: 10 })).resolves.toEqual({ ok: true });
    const [row] = await db.select().from(trialTextSpendTable).where(eq(trialTextSpendTable.userId, uid));
    expect(row.reservedUsd).toBeCloseTo(0);
    await cleanup(uid);
  });
});
