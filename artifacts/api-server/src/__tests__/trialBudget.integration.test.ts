/**
 * DB-backed proof of trial financial protection: atomic first-use, $0.11
 * restriction, $0.14 ceiling, operation idempotency, malformed-response charges.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { AiServiceUnavailableError, AI_SERVICE_UNAVAILABLE_MESSAGE } from "../lib/aiCustomerError.js";

async function expectMaskedAiError(p: Promise<unknown>, internal: RegExp) {
  const err = await p.then(
    () => { throw new Error("expected the call to reject"); },
    (e) => e,
  );
  expect(err).toBeInstanceOf(AiServiceUnavailableError);
  expect(err.message).toBe(AI_SERVICE_UNAVAILABLE_MESSAGE);
  expect(err.message).not.toMatch(/wavespeed|qwen|gemini|pricing|api[-_ ]?key|entitlement|provider/i);
  expect(err.internalReason).toMatch(internal);
  return err as AiServiceUnavailableError;
}
import { db, trialTextSpendTable, trialTextOperationsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import {
  reserveTrialTextSpend,
  reconcileTrialTextSpend,
  getTrialTextSpend,
  sizeTrialMaxTokens,
  STRUCTURED_JSON_TOKEN_FLOOR,
  startTrialTextRecovery,
  TrialBudgetExceededError,
  TrialSoftRestrictedError,
  TrialDuplicateOperationError,
} from "../lib/trialBudget.js";

type RawText = { provider: string; model: string; text: string; inputTokens: number; outputTokens: number; truncatedAtTokenLimit: boolean; latencyMs: number };
const geminiSpy = vi.fn(async (): Promise<RawText> => { throw new Error("gemini must not be called"); });
const wavespeedSpy = vi.fn(async (): Promise<RawText> => ({
  provider: "wavespeed", model: "qwen/qwen3.7-flash",
  text: '{"ok":true}', inputTokens: 10, outputTokens: 5,
  truncatedAtTokenLimit: false, latencyMs: 1,
}));

vi.mock("../lib/textProviders.js", () => ({
  callGeminiRaw: (...args: unknown[]) => (geminiSpy as (...a: unknown[]) => unknown)(...args),
  callQwenRaw: vi.fn(async () => { throw new Error("qwen must not be called"); }),
  callWavespeedRaw: (...args: unknown[]) => (wavespeedSpy as (...a: unknown[]) => unknown)(...args),
  isProviderOutageError: vi.fn(() => false),
}));

import { generateJson, generateJsonFast } from "../lib/aiJson.js";

const saved: Record<string, string | undefined> = {};
function setEnv(k: string, v?: string) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }

beforeEach(() => {
  geminiSpy.mockClear();
  wavespeedSpy.mockClear();
  wavespeedSpy.mockImplementation(async () => ({
    provider: "wavespeed", model: "qwen/qwen3.7-flash",
    text: '{"ok":true}', inputTokens: 10, outputTokens: 5,
    truncatedAtTokenLimit: false, latencyMs: 1,
  }));
  for (const k of [
    "WAVESPEED_API_KEY", "WAVESPEED_COST_PER_MILLION_INPUT_TOKENS", "WAVESPEED_COST_PER_MILLION_OUTPUT_TOKENS",
    "TRIAL_TEXT_EXPENDITURE_CEILING_USD", "TRIAL_TEXT_SOFT_THRESHOLD_USD", "TRIAL_TEXT_EXPENDITURE_TARGET_USD",
    "TRIAL_TEXT_PROVIDER", "ACTIVE_TEXT_PROVIDER",
  ]) saved[k] = process.env[k];
  setEnv("WAVESPEED_API_KEY", "sk-test");
  setEnv("WAVESPEED_COST_PER_MILLION_INPUT_TOKENS", "0.07");
  setEnv("WAVESPEED_COST_PER_MILLION_OUTPUT_TOKENS", "0.21");
  setEnv("TRIAL_TEXT_EXPENDITURE_CEILING_USD", "0.14");
  setEnv("TRIAL_TEXT_SOFT_THRESHOLD_USD", "0.11");
  setEnv("TRIAL_TEXT_EXPENDITURE_TARGET_USD", "0.09");
  setEnv("TRIAL_TEXT_PROVIDER", "wavespeed");
  setEnv("ACTIVE_TEXT_PROVIDER", "gemini");
});
afterEach(() => { for (const k of Object.keys(saved)) setEnv(k, saved[k]); });

async function cleanup(userId: string) {
  await db.delete(trialTextOperationsTable).where(eq(trialTextOperationsTable.userId, userId));
  await db.delete(trialTextSpendTable).where(eq(trialTextSpendTable.userId, userId));
}
async function seedSpend(userId: string, spentUsd: number) {
  await cleanup(userId);
  await db.insert(trialTextSpendTable).values({ userId, spentUsd, reservedUsd: 0, reservationCount: 0 });
}

describe("trial financial gate", () => {
  it("blocks a $0.02 request when $0.13 is already spent", async () => {
    const uid = `t-${randomUUID()}`;
    await seedSpend(uid, 0.13);
    await expect(reserveTrialTextSpend(uid, 0.02, `op-${randomUUID()}`, { essential: true }))
      .rejects.toBeInstanceOf(TrialBudgetExceededError);
    await cleanup(uid);
  });

  it("two simultaneous first-use requests cannot both pass an empty ledger", async () => {
    const uid = `t-${randomUUID()}`;
    await cleanup(uid); // no pre-existing row
    const results = await Promise.allSettled([
      reserveTrialTextSpend(uid, 0.10, `op-a-${randomUUID()}`, { essential: true }),
      reserveTrialTextSpend(uid, 0.10, `op-b-${randomUUID()}`, { essential: true }),
    ]);
    const fulfilled = results.filter(r => r.status === "fulfilled");
    const rejected = results.filter(r => r.status === "rejected");
    expect(fulfilled.length).toBe(1);
    expect(rejected.length).toBe(1);
    const spend = await getTrialTextSpend(uid);
    expect(spend.reservedUsd + spend.spentUsd).toBeLessThanOrEqual(0.14 + 1e-9);
    await cleanup(uid);
  });

  it("concurrent reserved amounts cannot exceed $0.14", async () => {
    const uid = `t-${randomUUID()}`;
    await cleanup(uid);
    const results = await Promise.allSettled([
      reserveTrialTextSpend(uid, 0.08, `op-c-${randomUUID()}`, { essential: true }),
      reserveTrialTextSpend(uid, 0.08, `op-d-${randomUUID()}`, { essential: true }),
    ]);
    expect(results.filter(r => r.status === "fulfilled").length).toBe(1);
    expect(results.filter(r => r.status === "rejected").length).toBe(1);
    await cleanup(uid);
  });

  it("$0.11 restriction blocks nonessential generation but allows essential", async () => {
    const uid = `t-${randomUUID()}`;
    await seedSpend(uid, 0.11);
    await expect(reserveTrialTextSpend(uid, 0.01, `op-ne-${randomUUID()}`, { essential: false }))
      .rejects.toBeInstanceOf(TrialSoftRestrictedError);
    await expect(reserveTrialTextSpend(uid, 0.01, `op-es-${randomUUID()}`, { essential: true }))
      .resolves.toMatchObject({ status: "reserved" });
    await cleanup(uid);
  });

  it("duplicate operation keys cannot reserve twice", async () => {
    const uid = `t-${randomUUID()}`;
    await cleanup(uid);
    const key = `op-dup-${randomUUID()}`;
    await reserveTrialTextSpend(uid, 0.01, key, { essential: true });
    await expect(reserveTrialTextSpend(uid, 0.01, key, { essential: true }))
      .rejects.toBeInstanceOf(TrialDuplicateOperationError);
    await cleanup(uid);
  });

  it("trial generateJson invokes WaveSpeed and zero Gemini calls", async () => {
    const uid = `t-${randomUUID()}`;
    await cleanup(uid);
    await generateJson({ system: "s", prompt: "p", plan: "trial", userId: uid, maxTokens: 16, essential: true });
    expect(wavespeedSpy).toHaveBeenCalled();
    expect(geminiSpy).not.toHaveBeenCalled();
    await cleanup(uid);
  });

  it("trial generateJsonFast (Forge) invokes WaveSpeed and zero Gemini calls", async () => {
    const uid = `t-${randomUUID()}`;
    await cleanup(uid);
    await generateJsonFast({ system: "s", prompt: "p", plan: "trial", userId: uid, maxTokens: 16 });
    expect(wavespeedSpy).toHaveBeenCalled();
    expect(geminiSpy).not.toHaveBeenCalled();
    await cleanup(uid);
  });

  it("missing customer entitlement blocks execution", async () => {
    await expectMaskedAiError(generateJson({ system: "s", prompt: "p" }), /entitlement/i);
    expect(wavespeedSpy).not.toHaveBeenCalled();
    expect(geminiSpy).not.toHaveBeenCalled();
  });

  it("paid starter retains Gemini", async () => {
    geminiSpy.mockImplementation(async () => ({
      provider: "gemini", model: "gemini", text: '{"ok":true}',
      inputTokens: 1, outputTokens: 1, truncatedAtTokenLimit: false, latencyMs: 1,
    }));
    await generateJson({ system: "s", prompt: "p", plan: "starter", userId: `paid-${randomUUID()}` });
    expect(geminiSpy).toHaveBeenCalled();
    expect(wavespeedSpy).not.toHaveBeenCalled();
  });

  it("malformed AI responses retain actual provider charges", async () => {
    const uid = `t-${randomUUID()}`;
    await cleanup(uid);
    wavespeedSpy.mockImplementation(async () => ({
      provider: "wavespeed", model: "qwen/qwen3.7-flash",
      text: "NOT JSON", inputTokens: 100, outputTokens: 50,
      truncatedAtTokenLimit: false, latencyMs: 1,
    }));
    await expectMaskedAiError(
      generateJson({ system: "s", prompt: "p", plan: "trial", userId: uid, maxTokens: 16, essential: true }),
      /not valid JSON/,
    );
    const spend = await getTrialTextSpend(uid);
    expect(spend.spentUsd).toBeGreaterThan(0);
    expect(geminiSpy).not.toHaveBeenCalled();
    await cleanup(uid);
  });

  it("oversized prompts cannot circumvent the ceiling", async () => {
    const uid = `t-${randomUUID()}`;
    await seedSpend(uid, 0.13);
    const huge = "x".repeat(5_000_000);
    await expect(generateJson({
      system: huge, prompt: huge, plan: "trial", userId: uid, maxTokens: 8192, essential: true,
    })).rejects.toBeInstanceOf(TrialBudgetExceededError);
    expect(wavespeedSpy).not.toHaveBeenCalled();
    await cleanup(uid);
  });

  it("duplicate generateJson operationKey returns stored result without a second provider call", async () => {
    const uid = `t-${randomUUID()}`;
    await cleanup(uid);
    const key = `op-gen-${randomUUID()}`;
    const first = await generateJson({ system: "s", prompt: "p", plan: "trial", userId: uid, maxTokens: 16, essential: true, operationKey: key });
    const second = await generateJson({ system: "s", prompt: "p", plan: "trial", userId: uid, maxTokens: 16, essential: true, operationKey: key });
    expect(first).toEqual(second);
    expect(wavespeedSpy).toHaveBeenCalledTimes(1);
    await cleanup(uid);
  });

  it("WaveSpeed spend is attributed independently of Google", async () => {
    const uid = `t-${randomUUID()}`;
    await cleanup(uid);
    const { db: pdb, platformCreditTransactionsTable } = await import("@workspace/db");
    const { eq } = await import("drizzle-orm");
    await generateJson({ system: "s", prompt: "p", plan: "trial", userId: uid, maxTokens: 16, essential: true, label: `attr-${uid}` });
    const ws = await pdb.select().from(platformCreditTransactionsTable).where(eq(platformCreditTransactionsTable.provider, "wavespeed"));
    const google = await pdb.select().from(platformCreditTransactionsTable).where(eq(platformCreditTransactionsTable.provider, "google-genai"));
    expect(ws.length).toBeGreaterThan(0);
    expect(google.filter(r => (r.description ?? "").includes(`attr-${uid}`)).length).toBe(0);
    await cleanup(uid);
  });

  it("stale reserved operations recover without re-executing the provider", async () => {
    const uid = `t-${randomUUID()}`;
    await cleanup(uid);
    const key = `op-stale-${randomUUID()}`;
    await reserveTrialTextSpend(uid, 0.01, key, { essential: true });
    await db.update(trialTextOperationsTable).set({ updatedAt: new Date(Date.now() - 20 * 60 * 1000) }).where(eq(trialTextOperationsTable.operationKey, key));
    const { recoverStaleTrialReservations } = await import("../lib/trialBudget.js");
    const n = await recoverStaleTrialReservations(15 * 60 * 1000);
    expect(n).toBeGreaterThan(0);
    const spend = await getTrialTextSpend(uid);
    expect(spend.spentUsd).toBeGreaterThan(0);
    expect(spend.reservedUsd).toBeCloseTo(0);
    await cleanup(uid);
  });

  it("reconciliation persists spent amount after a successful call", async () => {
    const uid = `t-${randomUUID()}`;
    await cleanup(uid);
    await generateJson({ system: "s", prompt: "p", plan: "trial", userId: uid, maxTokens: 16, essential: true });
    const spend = await getTrialTextSpend(uid);
    expect(spend.reservedUsd).toBeCloseTo(0);
    expect(spend.spentUsd).toBeGreaterThan(0);
    await cleanup(uid);
  });

  it("does not shrink structured JSON below the floor to chase the $0.09 target", () => {
    const r = sizeTrialMaxTokens({
      requestedMaxTokens: undefined,
      inputTokensBound: 100,
      costPerInputToken: 0.000001,
      costPerOutputToken: 0.0001,
      committedUsd: 0.089,
      targetUsd: 0.09,
    });
    expect(r.maxTokens).toBeGreaterThanOrEqual(STRUCTURED_JSON_TOKEN_FLOOR);
  });

  it("honors explicit maxTokens and never truncates them for the $0.09 target", () => {
    const r = sizeTrialMaxTokens({
      requestedMaxTokens: 8192,
      inputTokensBound: 10,
      costPerInputToken: 0.001,
      costPerOutputToken: 0.001,
      committedUsd: 0.08,
      targetUsd: 0.09,
    });
    expect(r.maxTokens).toBe(8192);
  });

  it("$0.09 is a target, not a hard block — $0.11 restriction still applies", async () => {
    const uid = `t-${randomUUID()}`;
    await cleanup(uid);
    await seedSpend(uid, 0.095);
    const r = await reserveTrialTextSpend(uid, 0.001, `op-target-${uid}`, { essential: false });
    expect(r.duplicate).toBe(false);
    await seedSpend(uid, 0.11);
    await expect(reserveTrialTextSpend(uid, 0.001, `op-soft-${uid}`, { essential: false }))
      .rejects.toBeInstanceOf(TrialSoftRestrictedError);
    const essential = await reserveTrialTextSpend(uid, 0.001, `op-ess-${uid}`, { essential: true });
    expect(essential.duplicate).toBe(false);
    await cleanup(uid);
  });

  it("starts scheduled trial recovery without re-executing the provider", async () => {
    const uid = `t-${randomUUID()}`;
    await cleanup(uid);
    await reserveTrialTextSpend(uid, 0.001, `op-sched-${uid}`, { essential: true });
    await db.update(trialTextOperationsTable)
      .set({ updatedAt: new Date(Date.now() - 20 * 60 * 1000) })
      .where(eq(trialTextOperationsTable.operationKey, `op-sched-${uid}`));
    const handle = startTrialTextRecovery(60_000, 15 * 60 * 1000);
    await new Promise((r) => setTimeout(r, 250));
    clearInterval(handle);
    const [op] = await db.select().from(trialTextOperationsTable)
      .where(eq(trialTextOperationsTable.operationKey, `op-sched-${uid}`));
    expect(op.status).toBe("reconciled");
    expect(wavespeedSpy).not.toHaveBeenCalled();
    await cleanup(uid);
  });

});
