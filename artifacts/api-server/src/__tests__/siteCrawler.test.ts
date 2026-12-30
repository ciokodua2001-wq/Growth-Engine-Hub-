import { afterEach, describe, expect, it, vi } from "vitest";
import { crawlSiteForSitemap, SiteCrawlError } from "../lib/siteCrawler.js";
import { assertPublicHttpUrl, UnsafeUrlError } from "../lib/urlSafety.js";

function htmlPage(head: string, body = "") {
  return new Response(`<!doctype html><html><head>${head}</head><body>${body}</body></html>`, {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function notFound() {
  return new Response("not found", { status: 404, headers: { "content-type": "text/plain" } });
}

describe("crawlSiteForSitemap", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("includes only accessible, indexable, canonical, in-scope pages and emits valid XML", async () => {
    const pages: Record<string, Response> = {
      "/": htmlPage(
        '<title>Home</title><link rel="canonical" href="https://example.com/">',
        `
          <a href="/good">Good</a>
          <a href="/good">Good duplicate</a>
          <a href="/noindex">Noindex</a>
          <a href="/redirect">Redirect</a>
          <a href="/canonical-away">Canonical away</a>
          <a href="/broken">Broken</a>
          <a href="https://other-site.test/elsewhere">External</a>
          <a href="/file.pdf">PDF</a>
        `,
      ),
      "/good": htmlPage('<title>Good</title><link rel="canonical" href="https://example.com/good">'),
      "/noindex": htmlPage('<meta name="robots" content="noindex, follow"><title>Hidden</title>'),
      "/canonical-away": htmlPage('<title>Duplicate</title><link rel="canonical" href="https://example.com/good">'),
      "/redirect-target": htmlPage('<title>Target</title><link rel="canonical" href="https://example.com/redirect-target">'),
    };

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      if (url.pathname === "/robots.txt") return notFound();
      if (url.pathname === "/redirect") {
        return new Response(null, { status: 301, headers: { location: "/redirect-target" } });
      }
      const page = pages[url.pathname];
      if (page) return page.clone();
      return notFound();
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await crawlSiteForSitemap("example.com");

    const urls = result.pages.map((p) => p.url);
    expect(result.status).toBe("complete");
    expect(urls).toContain("https://example.com/");
    expect(urls).toContain("https://example.com/good");
    expect(urls).toContain("https://example.com/redirect-target");
    expect(urls).not.toContain("https://example.com/noindex");
    expect(urls).not.toContain("https://example.com/redirect");
    expect(urls).not.toContain("https://example.com/canonical-away");
    expect(urls).not.toContain("https://example.com/broken");
    expect(urls.some((u) => u.includes("other-site.test"))).toBe(false);
    expect(urls.some((u) => u.endsWith(".pdf"))).toBe(false);
    expect(new Set(urls).size).toBe(urls.length);

    expect(result.stats.skippedNoindex).toBeGreaterThanOrEqual(1);
    expect(result.stats.skippedRedirect).toBeGreaterThanOrEqual(1);
    expect(result.stats.skippedCanonical).toBeGreaterThanOrEqual(1);
    expect(result.stats.skippedBroken).toBeGreaterThanOrEqual(1);

    expect(result.xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(result.xml).toContain('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">');
    expect(result.xml).toContain("</urlset>");
    expect((result.xml.match(/<loc>/g) ?? []).length).toBe(result.pages.length);
    expect(result.xml).not.toContain("noindex");
    expect(result.xml).not.toContain("<script");
  });

  it("rejects private and internal addresses", async () => {
    await expect(assertPublicHttpUrl("http://127.0.0.1/admin")).rejects.toBeInstanceOf(UnsafeUrlError);
    await expect(assertPublicHttpUrl("http://169.254.169.254/latest/meta-data")).rejects.toBeInstanceOf(UnsafeUrlError);
    await expect(assertPublicHttpUrl("http://10.0.0.5/")).rejects.toBeInstanceOf(UnsafeUrlError);
    await expect(assertPublicHttpUrl("http://localhost:8080/")).rejects.toBeInstanceOf(UnsafeUrlError);
    await expect(assertPublicHttpUrl("file:///etc/passwd")).rejects.toBeInstanceOf(UnsafeUrlError);
  });

  it("refuses to follow a redirect to a private address", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      if (url.pathname === "/robots.txt") return notFound();
      return new Response(null, { status: 301, headers: { location: "http://127.0.0.1/secret" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(crawlSiteForSitemap("https://example.com")).rejects.toBeInstanceOf(Error);
  });

  it("throws a clear error when the site returns no indexable pages", async () => {
    const fetchMock = vi.fn(async () => notFound());
    vi.stubGlobal("fetch", fetchMock);

    await expect(crawlSiteForSitemap("example.com")).rejects.toBeInstanceOf(SiteCrawlError);
  });

  it("marks a crawl as partial when the fetch limit is reached", async () => {
    const links = Array.from({ length: 65 }, (_, i) => `<a href="/page-${i}">Page ${i}</a>`).join("");
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      if (url.pathname === "/robots.txt") return notFound();
      if (url.pathname === "/") return htmlPage('<link rel="canonical" href="https://example.com/">', links);
      return htmlPage(`<link rel="canonical" href="https://example.com${url.pathname}">`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await crawlSiteForSitemap("example.com");
    expect(result.status).toBe("partial");
    expect(result.stats.hitLimit).toBe(true);
    expect(result.pages.length).toBeLessThan(66);
    expect(result.pages.length).toBeGreaterThan(0);
  });

  it("reports robots-blocked sites with a distinct error code", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      if (url.pathname === "/robots.txt") {
        return new Response("User-agent: *\nDisallow: /\n", { status: 200, headers: { "content-type": "text/plain" } });
      }
      return htmlPage('<link rel="canonical" href="https://example.com/">');
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(crawlSiteForSitemap("example.com")).rejects.toMatchObject({ code: "ROBOTS_BLOCKED" });
  });
});
