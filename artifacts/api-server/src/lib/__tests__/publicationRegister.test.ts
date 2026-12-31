import { describe, it, expect } from "vitest";
import {
  buildPublicationRegister,
  derivePublicationStatus,
  normalizeLiveUrl,
  probeUrl,
  siteUrl,
  summarizeRegister,
  type RegisterBlogPostRow,
} from "../publicationRegister.js";

function blogRow(over: Partial<RegisterBlogPostRow> = {}): RegisterBlogPostRow {
  return {
    id: 1,
    title: "How to Pass WAEC Mathematics",
    keyword: "waec mathematics",
    status: "complete",
    publicationStatus: "draft",
    destination: null,
    publishedUrl: null,
    publishedAt: null,
    verifiedAt: null,
    verificationNote: null,
    indexStatus: "unknown",
    indexCheckedAt: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    ...over,
  };
}

describe("publication status derivation", () => {
  it("treats freshly generated content as draft, never published", () => {
    expect(derivePublicationStatus({ publicationStatus: "draft", publishedUrl: null, verifiedAt: null })).toBe("draft");
  });

  it("requires a recorded URL before anything can be published", () => {
    expect(derivePublicationStatus({ publicationStatus: "published", publishedUrl: null, verifiedAt: null })).toBe("unverified");
    expect(derivePublicationStatus({ publicationStatus: "verified", publishedUrl: null, verifiedAt: null })).toBe("unverified");
  });

  it("keeps published and verified distinct", () => {
    expect(derivePublicationStatus({ publicationStatus: "published", publishedUrl: "https://x.test/p", verifiedAt: null })).toBe("published");
    expect(derivePublicationStatus({ publicationStatus: "published", publishedUrl: "https://x.test/p", verifiedAt: new Date() })).toBe("verified");
  });
});

describe("publication register", () => {
  it("lists generated blog posts as drafts with export instructions", () => {
    const entries = buildPublicationRegister({
      websiteUrl: "https://quantivarian.com",
      blogPosts: [blogRow()],
      comparisonPages: [],
      socialPosts: [],
    });
    expect(entries).toHaveLength(1);
    const e = entries[0];
    expect(e.kind).toBe("blog_post");
    expect(e.status).toBe("draft");
    expect(e.liveUrl).toBeNull();
    expect(e.verified).toBe(false);
    expect(e.autoPublishAvailable).toBe(false);
    expect(e.publishInstructions).toMatch(/does not publish to your website automatically/i);
    expect(e.indexStatus).toBe("unknown");
    expect(e.indexNote).toMatch(/Search Console/);
    expect(e.intendedDestination).toBe("https://quantivarian.com");
  });

  it("reports a recorded URL as published but not verified until checked", () => {
    const entries = buildPublicationRegister({
      websiteUrl: "https://quantivarian.com",
      blogPosts: [blogRow({ publicationStatus: "published", publishedUrl: "https://quantivarian.com/blog/waec", publishedAt: new Date("2026-02-01T00:00:00Z") })],
      comparisonPages: [],
      socialPosts: [],
    });
    expect(entries[0].status).toBe("published");
    expect(entries[0].liveUrl).toBe("https://quantivarian.com/blog/waec");
    expect(entries[0].verified).toBe(false);
  });

  it("marks a live-verified page as verified with its verification time", () => {
    const t = new Date("2026-02-02T10:00:00Z");
    const entries = buildPublicationRegister({
      websiteUrl: "https://quantivarian.com",
      blogPosts: [blogRow({ publicationStatus: "published", publishedUrl: "https://quantivarian.com/blog/waec", publishedAt: t, verifiedAt: t, verificationNote: "Live check passed" })],
      comparisonPages: [],
      socialPosts: [],
    });
    expect(entries[0].status).toBe("verified");
    expect(entries[0].verified).toBe(true);
    expect(entries[0].verifiedAt).toBe(t.toISOString());
    expect(entries[0].verificationNote).toBe("Live check passed");
  });

  it("does not call a social post verified without provider evidence", () => {
    const entries = buildPublicationRegister({
      websiteUrl: null,
      blogPosts: [],
      comparisonPages: [],
      socialPosts: [
        { id: 1, platform: "x", caption: "hello", status: "published", publishedAt: new Date(), externalPostId: null, createdAt: new Date() },
        { id: 2, platform: "x", caption: "hello", status: "published", publishedAt: new Date(), externalPostId: "12345", createdAt: new Date() },
      ],
    });
    const noEvidence = entries.find((e) => e.id === 1)!;
    const withEvidence = entries.find((e) => e.id === 2)!;
    expect(noEvidence.status).toBe("unverified");
    expect(noEvidence.verified).toBe(false);
    expect(withEvidence.status).toBe("verified");
    expect(withEvidence.verified).toBe(true);
  });

  it("summarises counts without conflating states", () => {
    const entries = buildPublicationRegister({
      websiteUrl: "https://x.test",
      blogPosts: [
        blogRow({ id: 1 }),
        blogRow({ id: 2, publicationStatus: "published", publishedUrl: "https://x.test/a", publishedAt: new Date() }),
        blogRow({ id: 3, publicationStatus: "published", publishedUrl: "https://x.test/b", publishedAt: new Date(), verifiedAt: new Date() }),
      ],
      comparisonPages: [],
      socialPosts: [],
    });
    const s = summarizeRegister(entries);
    expect(s.total).toBe(3);
    expect(s.byStatus.draft).toBe(1);
    expect(s.byStatus.published).toBe(1);
    expect(s.byStatus.verified).toBe(1);
    expect(s.published).toBe(2);
    expect(s.note).toMatch(/not the same as published/i);
  });
});

describe("live URL validation", () => {
  it("accepts a public http(s) URL and adds a scheme when missing", () => {
    expect(normalizeLiveUrl("https://quantivarian.com/blog/x")).toBe("https://quantivarian.com/blog/x");
    expect(normalizeLiveUrl("quantivarian.com/blog/x")).toBe("https://quantivarian.com/blog/x");
  });
  it("rejects empty input and internal hosts", () => {
    expect(normalizeLiveUrl("")).toBeNull();
    expect(normalizeLiveUrl("http://localhost:4002/api/version")).toBeNull();
    expect(normalizeLiveUrl("http://127.0.0.1/x")).toBeNull();
    expect(normalizeLiveUrl("http://192.168.1.5/x")).toBeNull();
    expect(normalizeLiveUrl("ftp://example.com/x")).toBeNull();
  });
  it("builds site URLs from the project website", () => {
    expect(siteUrl("quantivarian.com")).toBe("https://quantivarian.com");
    expect(siteUrl("https://quantivarian.com/", "compare/ulesson")).toBe("https://quantivarian.com/compare/ulesson");
    expect(siteUrl(null)).toBeNull();
  });
});

describe("live publication verification", () => {
  const okFetch = (async () => new Response("<html><h1>How to Pass WAEC Mathematics</h1></html>", { status: 200 })) as unknown as typeof fetch;
  const missFetch = (async () => new Response("<html><h1>Some other page</h1></html>", { status: 200 })) as unknown as typeof fetch;
  const errFetch = (async () => new Response("not found", { status: 404 })) as unknown as typeof fetch;

  it("passes only when the page is live and contains the content", async () => {
    const r = await probeUrl("https://quantivarian.com/blog/waec", "How to Pass WAEC Mathematics", okFetch);
    expect(r.ok).toBe(true);
    expect(r.note).toMatch(/Live check passed/);
  });
  it("fails when the page does not contain the content", async () => {
    const r = await probeUrl("https://quantivarian.com/blog/waec", "How to Pass WAEC Mathematics", missFetch);
    expect(r.ok).toBe(false);
    expect(r.note).toMatch(/title.*not found/i);
  });
  it("fails on a non-2xx response", async () => {
    const r = await probeUrl("https://quantivarian.com/blog/waec", "How to Pass WAEC Mathematics", errFetch);
    expect(r.ok).toBe(false);
    expect(r.note).toMatch(/HTTP 404/);
  });
});