import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildSocialImagePrompt,
  getFalImageModel,
  getFalImageQueueUrl,
  getFalRequestsBaseUrl,
  getFalImageSize,
  normalizeFalRequestId,
} from "../socialPostImages.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("fal.ai queue integration", () => {
  it("uses the previously tested Flux Schnell queue endpoint by default", () => {
    expect(getFalImageModel()).toBe("fal-ai/flux-1/schnell");
    expect(getFalImageQueueUrl()).toBe("https://queue.fal.run/fal-ai/flux-1/schnell");
  });

  it("builds status/result URLs on the model family path, not the full model path", () => {
    // Verified against the live API: submitting to fal-ai/flux-1/schnell returns
    // status_url https://queue.fal.run/fal-ai/flux-1/requests/<id>/status
    expect(getFalRequestsBaseUrl()).toBe("https://queue.fal.run/fal-ai/flux-1");
    expect(getFalRequestsBaseUrl("fal-ai/flux/schnell")).toBe("https://queue.fal.run/fal-ai/flux");
  });

  it("normalizes model-prefixed request IDs for Fal status/result URLs", () => {
    expect(normalizeFalRequestId("fal-ai/model-name:123e4567-e89b-12d3-a456-426614174000"))
      .toBe("123e4567-e89b-12d3-a456-426614174000");
    expect(normalizeFalRequestId("123e4567-e89b-12d3-a456-426614174000"))
      .toBe("123e4567-e89b-12d3-a456-426614174000");
  });
});

describe("social post image art direction", () => {
  it("uses the platform-appropriate crop for each social network", () => {
    expect(getFalImageSize("instagram")).toBe("portrait_4_3");
    expect(getFalImageSize("TikTok")).toBe("portrait_16_9");
    expect(getFalImageSize("linkedin")).toBe("landscape_16_9");
    expect(getFalImageSize("facebook")).toBe("landscape_4_3");
    expect(getFalImageSize("x")).toBe("square_hd");
    expect(getFalImageSize("unknown")).toBe("square_hd");
  });

  it("retains the post-specific visual brief and instructs a beautiful, clean photo", () => {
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
