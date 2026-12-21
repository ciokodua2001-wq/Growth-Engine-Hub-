import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  resolveTextProviderForPlan,
  getTrialTextProvider,
  getTrialTextModel,
  getTrialExpenditureCeilingUsd,
  getTextProviderFallback,
  checkTextProviderReadiness,
  getWavespeedBaseUrl,
  getWavespeedTextModel,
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
    expect(getWavespeedBaseUrl()).toBe(WAVESPEED_DEFAULT_BASE_URL);
  });

  it("is fail-closed: trial provider never falls back to an expensive model", () => {
    setEnv("TEXT_PROVIDER_FALLBACK", "qwen");
    expect(getTextProviderFallback("wavespeed")).toBeNull();
  });

  it("enforces a configurable trial expenditure ceiling", () => {
    expect(getTrialExpenditureCeilingUsd()).toBe(0); // disabled until set
    setEnv("TRIAL_TEXT_EXPENDITURE_CEILING_USD", "25.50");
    expect(getTrialExpenditureCeilingUsd()).toBe(25.5);
  });

  it("reports unconfigured WaveSpeed as not-ready (graceful fail)", () => {
    expect(checkTextProviderReadiness("wavespeed")).toMatchObject({ ok: false, provider: "wavespeed" });
    setEnv("WAVESPEED_API_KEY", "sk-test");
    expect(checkTextProviderReadiness("wavespeed")).toMatchObject({ ok: true, provider: "wavespeed" });
  });

  it("honours an operator-configured trial provider override", () => {
    setEnv("TRIAL_TEXT_PROVIDER", "qwen");
    expect(resolveTextProviderForPlan("trial")).toBe("qwen");
  });
});
