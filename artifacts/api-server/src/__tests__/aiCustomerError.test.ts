import { describe, it, expect, afterEach } from "vitest";
import {
  AI_SERVICE_UNAVAILABLE_MESSAGE,
  AiServiceUnavailableError,
  toCustomerFacingAiError,
} from "../lib/aiCustomerError.js";
import { TrialBudgetExceededError, TrialSoftRestrictedError } from "../lib/trialBudget.js";
import { checkRuntimeReadiness } from "../lib/runtimeReadiness.js";

const ENV_KEYS = [
  "WAVESPEED_API_KEY",
  "WAVESPEED_COST_PER_MILLION_INPUT_TOKENS",
  "WAVESPEED_COST_PER_MILLION_OUTPUT_TOKENS",
  "ACTIVE_TEXT_PROVIDER",
  "TEXT_PROVIDER_FALLBACK",
  "TURNSTILE_ENABLED",
  "TURNSTILE_SECRET_KEY",
  "WAVESPEED_AI_API_KEY",
  "DEFAULT_OBJECT_STORAGE_BUCKET_ID",
  "TOKEN_ENCRYPTION_KEY",
] as const;
const saved: Record<string, string | undefined> = {};
for (const k of ENV_KEYS) saved[k] = process.env[k];

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("customer-facing AI errors", () => {
  it("hides internal provider/pricing details behind one generic message", () => {
    const internal = new Error("WaveSpeed pricing is not configured - billable trial execution is blocked.");
    const masked = toCustomerFacingAiError(internal, { label: "analysis" });
    expect(masked.message).toBe(AI_SERVICE_UNAVAILABLE_MESSAGE);
    expect(masked.message).not.toMatch(/wavespeed|pricing|quota|provider/i);
    expect((masked as AiServiceUnavailableError).internalReason).toBe(internal.message);
  });

  it("keeps deliberate product budget messages intact", () => {
    const ceiling = new TrialBudgetExceededError(0.14, 0.15, 0.02);
    expect(toCustomerFacingAiError(ceiling)).toBe(ceiling);
    expect(toCustomerFacingAiError(ceiling).message).toMatch(/free-trial AI limit/i);
    const soft = new TrialSoftRestrictedError(0.11, 0.12);
    expect(toCustomerFacingAiError(soft)).toBe(soft);
  });

  it("never leaks guard/provider names through an AiServiceUnavailableError message", () => {
    const err = new AiServiceUnavailableError("WAVESPEED_API_KEY missing at /internal/path");
    expect(err.message).toBe(AI_SERVICE_UNAVAILABLE_MESSAGE);
  });
});

describe("runtime readiness gate", () => {
  it("is not ready when WaveSpeed trial pricing is missing, ready once configured", () => {
    process.env.TOKEN_ENCRYPTION_KEY = "x".repeat(64);
    process.env.WAVESPEED_API_KEY = "sk-test";
    delete process.env.WAVESPEED_COST_PER_MILLION_INPUT_TOKENS;
    delete process.env.WAVESPEED_COST_PER_MILLION_OUTPUT_TOKENS;
    process.env.WAVESPEED_AI_API_KEY = "ws-test";
    process.env.DEFAULT_OBJECT_STORAGE_BUCKET_ID = "bucket";
    process.env.ACTIVE_TEXT_PROVIDER = "gemini";
    delete process.env.TURNSTILE_ENABLED;

    const before = checkRuntimeReadiness();
    expect(before.ok).toBe(false);
    expect(before.checks.find((c) => c.name === "text_trial_wavespeed")).toMatchObject({ ok: false });

    process.env.WAVESPEED_COST_PER_MILLION_INPUT_TOKENS = "0.03";
    process.env.WAVESPEED_COST_PER_MILLION_OUTPUT_TOKENS = "0.13";
    const after = checkRuntimeReadiness();
    expect(after.checks.find((c) => c.name === "text_trial_wavespeed")).toMatchObject({ ok: true });
    expect(after.checks.find((c) => c.name === "video_rendering")).toMatchObject({ ok: true });
  });

  it("fails closed if Turnstile is enabled without a secret", () => {
    process.env.TOKEN_ENCRYPTION_KEY = "x".repeat(64);
    process.env.WAVESPEED_API_KEY = "sk-test";
    process.env.WAVESPEED_COST_PER_MILLION_INPUT_TOKENS = "0.03";
    process.env.WAVESPEED_COST_PER_MILLION_OUTPUT_TOKENS = "0.13";
    process.env.WAVESPEED_AI_API_KEY = "ws-test";
    process.env.DEFAULT_OBJECT_STORAGE_BUCKET_ID = "bucket";
    process.env.ACTIVE_TEXT_PROVIDER = "gemini";
    process.env.TURNSTILE_ENABLED = "true";
    delete process.env.TURNSTILE_SECRET_KEY;
    const result = checkRuntimeReadiness();
    expect(result.checks.find((c) => c.name === "turnstile")).toMatchObject({ ok: false });
    expect(result.ok).toBe(false);
  });
});
