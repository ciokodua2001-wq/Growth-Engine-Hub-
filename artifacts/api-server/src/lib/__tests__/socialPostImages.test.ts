import { afterEach, describe, expect, it, vi } from "vitest";
import { buildSocialImagePrompt, getFalImageSize } from "../socialPostImages.js";

afterEach(() => {
  vi.unstubAllEnvs();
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
