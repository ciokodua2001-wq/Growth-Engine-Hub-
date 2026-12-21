import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildSocialImagePrompt,
  getFalImageModel,
  getFalImageQueueUrl,
  getFalRequestsBaseUrl,
  getFalImageSize,
  normalizeFalRequestId,
} from "../socialPostImages.js";

afterEach(() => vi.unstubAllEnvs());

describe("WaveSpeed image endpoint configuration", () => {
  it("uses FLUX 3.1 text-to-image with a WaveSpeed-specific image endpoint", () => {
    expect(getFalImageModel()).toBe("black-forest-labs/flux-3.1-image/text-to-image");
    expect(getFalImageQueueUrl()).toBe("https://api.wavespeed.ai/api/v3/black-forest-labs/flux-3.1-image/text-to-image");
  });

  it("keeps image configuration independent from the text endpoint", () => {
    vi.stubEnv("WAVESPEED_BASE_URL", "https://llm.example.test/v1");
    vi.stubEnv("WAVESPEED_IMAGE_BASE_URL", "https://image.example.test/api/v3/");
    vi.stubEnv("WAVESPEED_IMAGE_MODEL", "vendor/model");
    expect(getFalImageQueueUrl()).toBe("https://image.example.test/api/v3/vendor/model");
    expect(getFalRequestsBaseUrl()).toContain("image.example.test");
  });

  it("uses the published WaveSpeed FLUX 3.1 fast 1K $0.015 unit price", async () => {
    const config = await import("../textProviderConfig.js");
    expect(config.getWavespeedSocialImageCostUsd()).toBe(0.015);
  });
});

describe("social post image art direction", () => {
  it("uses the platform-appropriate aspect ratio", () => {
    expect(getFalImageSize("instagram")).toBe("4:3");
    expect(getFalImageSize("TikTok")).toBe("9:16");
    expect(getFalImageSize("linkedin")).toBe("16:9");
    expect(getFalImageSize("facebook")).toBe("4:3");
    expect(getFalImageSize("x")).toBe("1:1");
    expect(getFalImageSize("unknown")).toBe("1:1");
  });

  it("retains the specific visual brief and forbids text and invented logos", () => {
    const prompt = buildSocialImagePrompt(
      "A Nigerian teacher smiles as a student masters a difficult maths concept in class.",
      "instagram",
    );
    expect(prompt).toContain("Nigerian teacher");
    expect(prompt).toContain("directly complements the specific social post");
    expect(prompt).toContain("beautiful");
    expect(prompt).toContain("No text");
    expect(prompt).toContain("instagram");
  });
});
