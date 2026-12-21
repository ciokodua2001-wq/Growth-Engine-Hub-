/**
 * Proves account-specific routing with mocked provider transports: trial never
 * invokes Gemini (even with an explicit override), paid stays on Gemini until
 * benchmark approval, and unknown entitlements fail closed.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { randomUUID } from "node:crypto";

const mockRaw = (provider: string) => ({
  provider,
  model: `${provider}-model`,
  text: '{"ok":true}',
  inputTokens: 0,
  outputTokens: 0,
  truncatedAtTokenLimit: false,
  latencyMs: 1,
});

vi.mock("../lib/textProviders.js", () => ({
  callGeminiRaw: vi.fn(async () => mockRaw("gemini")),
  callQwenRaw: vi.fn(async () => mockRaw("qwen")),
  callWavespeedRaw: vi.fn(async () => mockRaw("wavespeed")),
  isProviderOutageError: vi.fn(() => false),
}));

import { generateJson } from "../lib/aiJson.js";
import { callGeminiRaw, callWavespeedRaw, callQwenRaw } from "../lib/textProviders.js";

const saved: Record<string, string | undefined> = {};
function setEnv(k: string, v?: string) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }

beforeEach(() => {
  vi.clearAllMocks();
  for (const k of ["WAVESPEED_API_KEY", "WAVESPEED_COST_PER_MILLION_INPUT_TOKENS", "WAVESPEED_COST_PER_MILLION_OUTPUT_TOKENS", "ACTIVE_TEXT_PROVIDER", "TRIAL_TEXT_PROVIDER", "TEXT_PROVIDER_FALLBACK"]) {
    saved[k] = process.env[k];
  }
  setEnv("WAVESPEED_API_KEY", "sk-test");
  setEnv("WAVESPEED_COST_PER_MILLION_INPUT_TOKENS", "0.07");
  setEnv("WAVESPEED_COST_PER_MILLION_OUTPUT_TOKENS", "0.21");
  setEnv("TRIAL_TEXT_PROVIDER", "wavespeed");
  setEnv("ACTIVE_TEXT_PROVIDER", "gemini");
  setEnv("TEXT_PROVIDER_FALLBACK", "none");
});
afterEach(() => { for (const k of Object.keys(saved)) setEnv(k, saved[k]); });

describe("account-specific text routing (mocked transports)", () => {
  it("trial routes to WaveSpeed only and never invokes Gemini", async () => {
    await generateJson({ system: "s", prompt: "p", plan: "trial", userId: `rt-${randomUUID()}` });
    expect(callWavespeedRaw).toHaveBeenCalledTimes(1);
    expect(callGeminiRaw).not.toHaveBeenCalled();
  });

  it("trial ignores an explicit provider override (no Gemini circumvent)", async () => {
    await generateJson({ system: "s", prompt: "p", plan: "trial", provider: "gemini", userId: `rt-${randomUUID()}` });
    expect(callWavespeedRaw).toHaveBeenCalledTimes(1);
    expect(callGeminiRaw).not.toHaveBeenCalled();
  });

  it("paid retains Gemini (until benchmark approval)", async () => {
    await generateJson({ system: "s", prompt: "p", plan: "starter", userId: `paid-${randomUUID()}` });
    expect(callGeminiRaw).toHaveBeenCalledTimes(1);
    expect(callWavespeedRaw).not.toHaveBeenCalled();
  });

  it("unknown entitlement fails closed (no provider invoked)", async () => {
    await expect(generateJson({ system: "s", prompt: "p", plan: "custom-unknown", userId: `u-${randomUUID()}` })).rejects.toThrow(/entitlement/);
    expect(callGeminiRaw).not.toHaveBeenCalled();
    expect(callWavespeedRaw).not.toHaveBeenCalled();
    expect(callQwenRaw).not.toHaveBeenCalled();
  });
});
