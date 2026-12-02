import { describe, it, expect, beforeAll } from "vitest";

// The share page signs with a secret from the environment; set one before import.
beforeAll(() => {
  process.env.SOCIAL_SHARE_SECRET = "test-share-secret-value";
});

const load = async () => import("../socialSharePage.js");

describe("social share page", () => {
  it("accepts a token it signed and rejects a forged one", async () => {
    const { signSocialShareToken, verifySocialShareToken } = await load();
    const token = signSocialShareToken(42);
    expect(verifySocialShareToken(42, token)).toBe(true);
    expect(verifySocialShareToken(43, token)).toBe(false);
    expect(verifySocialShareToken(42, "not-a-token")).toBe(false);
    expect(verifySocialShareToken(42, undefined)).toBe(false);
  });

  it("embeds the image and caption as Open Graph tags the platforms read", async () => {
    const { renderSocialShareHtml } = await load();
    const html = renderSocialShareHtml({
      caption: "Is your child studying hard?",
      hashtags: "#NigerianParents",
      cta: "Get started today.",
      imageUrl: "https://cdn.example.test/post.jpg",
      platform: "facebook",
    });
    expect(html).toContain('<meta property="og:image" content="https://cdn.example.test/post.jpg" />');
    expect(html).toContain('name="twitter:card" content="summary_large_image"');
    expect(html).toContain("#NigerianParents");
    expect(html).toContain("Get started today.");
    expect(html).toContain("summary_large_image");
  });

  it("escapes markup so post text cannot inject tags", async () => {
    const { renderSocialShareHtml } = await load();
    const html = renderSocialShareHtml({
      caption: 'He said "buy <script>alert(1)</script>"',
      imageUrl: null,
      platform: "linkedin",
    });
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;");
    // No image means no og:image, and a plain summary card.
    expect(html).not.toContain("og:image");
    expect(html).toContain('name="twitter:card" content="summary"');
  });

  it("never brands the card with GrowthForge", async () => {
    const { renderSocialShareHtml } = await load();
    const html = renderSocialShareHtml({
      caption: "Is your child studying hard?",
      imageUrl: "https://cdn.example.test/post.jpg",
      platform: "facebook",
    });
    // The audience must not see which tool produced the post.
    expect(html).not.toMatch(/growthforge/i);
    expect(html).not.toContain("og:site_name");
  });

  it("uses the client's own brand when one is configured", async () => {
    const { renderSocialShareHtml } = await load();
    const html = renderSocialShareHtml({
      caption: "Is your child studying hard?",
      imageUrl: null,
      platform: "facebook",
      siteName: "Quantivarian",
    });
    expect(html).toContain('<meta property="og:site_name" content="Quantivarian" />');
    expect(html).not.toMatch(/growthforge/i);
  });
});
