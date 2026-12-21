import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  resolveTextProviderForPlan,
  resolveTextProviderChainForPlan,
  getTrialTextProvider,
  getTrialTextModel,
  getTrialExpenditureCeilingUsd,
  getTextProviderFallback,
  checkTextProviderReadiness,
  getWavespeedBaseUrl,
  getWavespeedTextModel,
  getWavespeedCostRates,
  WAVESPEED_DEFAULT_BASE_URL,
  WAVESPEED_DEFAULT_MODEL,
} from "../lib/textProviderConfig.js";

const savedEnv: Record<string, string | undefined> = {};

function setEnv(k: string, v?: string) {
  if (v === undefined) delete process.env[k];
  else process.env[k] = v;
}

beforeEach(() => {
  for (const k of [
    "TRIAL_TEXT_PROVIDER", "TRIAL_TEXT_MODEL", "TRIAL_TEXT_EXPENDITURE_CEILING_USD",
    "WAVESPEED_API_KEY", "WAVESPEED_BASE_URL", "WAVESPEED_TEXT_MODEL",
    "WAVESPEED_COST_PER_MILLION_INPUT_TOKENS", "WAVESPEED_COST_PER_MILLION_OUTPUT_TOKENS",
    "ACTIVE_TEXT_PROVIDER", "TEXT_PROVIDER_FALLBACK",
  ]) { savedEnv[k] = process.env[k]; delete process.env[k]; }
});
afterEach(() => {
  for (const k of Object.keys(savedEnv)) {
    setEnv(k, savedEnv[k]);
  }
});

describe("trial text provider routing (WaveSpeed)", () => {
  it("routes trial accounts to WaveSpeed by default", () => {
    expect(getTrialTextProvider()).toBe("wavespeed");
    expect(resolveTextProviderForPlan("trial")).toBe("wavespeed");
  });

  it("keeps paid plans on the production provider (unchanged)", () => {
    expect(resolveTextProviderForPlan("starter")).toBe("gemini");
    expect(resolveTextProviderForPlan("get-going")).toBe("gemini");
    expect(resolveTextProviderForPlan("growth")).toBe("gemini");
    expect(resolveTextProviderForPlan("agency")).toBe("gemini");
    expect(resolveTextProviderForPlan(null)).toBe("gemini");
  });

  it("defaults the trial model to qwen/qwen3.7-flash", () => {
    expect(getTrialTextModel()).toBe("qwen/qwen3.7-flash");
    expect(getWavespeedTextModel()).toBe(WAVESPEED_DEFAULT_MODEL);
    expect(WAVESPEED_DEFAULT_MODEL).toBe("qwen/qwen3.7-flash");
  });

  it("uses the WaveSpeed base URL", () => {
    expect(getWavespeedBaseUrl()).toBe("https://llm.wavespeed.ai/v1");
    expect(WAVESPEED_DEFAULT_BASE_URL).toBe("https://llm.wavespeed.ai/v1");
  });

  it("is fail-closed for trial, but paid supports Gemini fallback", () => {
    // Trial chain never includes Gemini (fail-closed).
    expect(resolveTextProviderChainForPlan("trial")).toEqual(["wavespeed"]);
    // Paid wavespeed-primary fails over to Gemini.
    expect(getTextProviderFallback("wavespeed")).toBe("gemini");
    setEnv("TEXT_PROVIDER_FALLBACK", "none");
    expect(getTextProviderFallback("wavespeed")).toBeNull();
  });

  it("enforces a configurable trial expenditure ceiling (default $0.14)", () => {
    expect(getTrialExpenditureCeilingUsd()).toBe(0.14);
    setEnv("TRIAL_TEXT_EXPENDITURE_CEILING_USD", "25.50");
    expect(getTrialExpenditureCeilingUsd()).toBe(25.5);
  });

  it("reports unconfigured WaveSpeed as not-ready (graceful fail)", () => {
    expect(checkTextProviderReadiness("wavespeed")).toMatchObject({ ok: false, provider: "wavespeed" });
    setEnv("WAVESPEED_API_KEY", "sk-test");
    // Key present but pricing missing -> still not billable.
    expect(checkTextProviderReadiness("wavespeed")).toMatchObject({ ok: false, provider: "wavespeed" });
    setEnv("WAVESPEED_COST_PER_MILLION_INPUT_TOKENS", "0.07");
    setEnv("WAVESPEED_COST_PER_MILLION_OUTPUT_TOKENS", "0.21");
    expect(checkTextProviderReadiness("wavespeed")).toMatchObject({ ok: true, provider: "wavespeed" });
  });

  it("resolves the authoritative per-plan chain (trial fail-closed, paid has fallback)", () => {
    expect(resolveTextProviderChainForPlan("trial")).toEqual(["wavespeed"]);
    // Paid chain: current active provider (+ fallback) — unchanged until benchmark approved.
    expect(resolveTextProviderChainForPlan("starter").length).toBeGreaterThanOrEqual(1);
  });

  it("accounts WaveSpeed spend with WaveSpeed rates, never Gemini pricing", () => {
    expect(getWavespeedCostRates()).toEqual({ costPerInputToken: 0, costPerOutputToken: 0 });
    setEnv("WAVESPEED_COST_PER_MILLION_INPUT_TOKENS", "0.07");
    setEnv("WAVESPEED_COST_PER_MILLION_OUTPUT_TOKENS", "0.21");
    expect(getWavespeedCostRates()).toEqual({ costPerInputToken: 7e-8, costPerOutputToken: 2.1e-7 });
  });

  it("ignores an unauthorized trial provider override (locked to WaveSpeed)", () => {
    setEnv("TRIAL_TEXT_PROVIDER", "qwen");
    expect(resolveTextProviderForPlan("trial")).toBe("wavespeed");
    expect(getTrialTextProvider()).toBe("wavespeed");
  });
});
