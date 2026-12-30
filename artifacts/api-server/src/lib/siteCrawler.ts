import { assertPublicHttpUrl, UnsafeUrlError } from "./urlSafety.js";

/**
 * Real website crawler used to build XML sitemaps.
 *
 * Sitemap URLs are discovered by following links from the customer's own site,
 * never invented by an AI model. Every fetched URL passes through the SSRF
 * guard (including every redirect hop), robots.txt Disallow rules are honored,
 * and only 200 HTML pages that are indexable and self-canonical are included.
 *
 * Google's sitemap guidance: only canonical, indexable URLs belong in a
 * sitemap, and lastmod must be accurate. We therefore omit changefreq and
 * priority (ignored by Google) and only emit lastmod when the server sent a
 * valid Last-Modified header.
 */

export const CRAWL_LIMITS = {
  maxFetches: 60,
  maxUrls: 200,
  maxDepth: 3,
  timeoutMs: 8000,
  maxBodyBytes: 2_000_000,
  concurrency: 4,
} as const;

export interface SitemapPage {
  url: string;
  lastmod?: string;
  pageName?: string;
}

export interface SitemapCrawlStats {
  discovered: number;
  crawled: number;
  included: number;
  skippedNoindex: number;
  skippedRedirect: number;
  skippedBroken: number;
  skippedNonHtml: number;
  skippedCanonical: number;
  skippedRobots: number;
  skippedDuplicate: number;
  skippedOutOfScope: number;
  hitLimit: boolean;
}

export interface SitemapCrawlResult {
  siteUrl: string;
  status: "complete" | "partial";
  pages: SitemapPage[];
  stats: SitemapCrawlStats;
  xml: string;
}

export class SiteCrawlError extends Error {
  code?: "ROBOTS_BLOCKED";
  constructor(message: string, code?: "ROBOTS_BLOCKED") {
    super(message);
    this.name = "SiteCrawlError";
    this.code = code;
  }
}

const USER_AGENT = "GrowthForge-SitemapBot/1.0 (+https://usegrowthforge.com)";

/** Normalize a URL for dedupe/comparison: lowercase host, no hash, no trailing slash. */
function urlKey(u: URL): string {
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  const port = u.port && u.port !== "80" && u.port !== "443" ? `:${u.port}` : "";
  let path = u.pathname || "/";
  if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
  return `${host}${port}${path}${u.search}`;
}

function siteHostOf(u: URL): string {
  return u.hostname.toLowerCase().replace(/^www\./, "");
}

function sameSite(a: URL, b: URL): boolean {
  return siteHostOf(a) === siteHostOf(b) && (a.protocol === "http:" || a.protocol === "https:");
}

function normalizeForOutput(u: URL): URL {
  const out = new URL(u.toString());
  out.hash = "";
  out.hostname = out.hostname.toLowerCase();
  out.username = "";
  out.password = "";
  return out;
}

function stripWww(u: URL): URL {
  const out = new URL(u.toString());
  if (out.hostname.toLowerCase().startsWith("www.")) out.hostname = out.hostname.slice(4);
  return out;
}

/** Canonical comparison tolerates a trailing-slash difference and the www prefix. */
function canonicalEquivalent(a: URL, b: URL): boolean {
  return urlKey(stripWww(a)) === urlKey(stripWww(b));
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/gi, "&")
    .replace(/&#0*38;/g, "&")
    .replace(/&#x0*26;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;/g, "'")
    .replace(/&apos;/gi, "'");
}

const SKIP_EXTENSIONS =
  /\.(?:jpe?g|png|gif|webp|svg|ico|bmp|tiff?|mp4|webm|mov|avi|mp3|wav|ogg|pdf|zip|rar|7z|gz|tar|docx?|xlsx?|pptx?|csv|css|js|mjs|json|xml|rss|atom|woff2?|ttf|eot)$/i;

const SKIP_PATH_PATTERNS = [
  /^\/(?:wp-admin|wp-login\.php|wp-json|xmlrpc\.php)(?:\/|$)/i,
  /^\/(?:cart|checkout|basket|bag)(?:\/|$)/i,
  /^\/(?:account|my-account|login|signin|sign-in|logout|register|signup|sign-up)(?:\/|$)/i,
  /^\/(?:search|buscar|suche|recherche)(?:\/|$)/i,
  /^\/(?:cdn-cgi|_next|_nuxt|assets|static)(?:\/|$)/i,
  /^\/(?:feed|rss|atom|comments\/feed)(?:\/|$)/i,
];

/** Paths we never crawl: query strings, session ids, non-page paths and assets. */
function isCrawlablePageUrl(u: URL): boolean {
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  if (u.search) return false; // query-string URLs are duplicate/faceted/session risk
  const path = u.pathname || "/";
  if (SKIP_EXTENSIONS.test(path)) return false;
  if (SKIP_PATH_PATTERNS.some((re) => re.test(path))) return false;
  return true;
}

/* ── Minimal robots.txt support ───────────────────────────────────────── */

interface RobotsRule {
  allow: boolean;
  pattern: string;
}

function robotsPatternMatches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith("$");
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const escaped = body
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  const re = new RegExp(`^${escaped}${anchored ? "$" : ""}`);
  return re.test(path);
}

function parseRobots(txt: string): RobotsRule[] {
  const rules: RobotsRule[] = [];
  let agents: string[] = [];
  let collectingRules = false;
  let applies = false;

  for (const rawLine of txt.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const idx = line.indexOf(":");
    if (idx < 0) continue;
    const field = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();

    if (field === "user-agent") {
      if (collectingRules) {
        agents = [];
        collectingRules = false;
      }
      agents.push(value.toLowerCase());
      applies = agents.some((a) => a === "*" || a.includes("growthforge"));
      continue;
    }
    if (field === "allow" || field === "disallow") {
      collectingRules = true;
      if (!applies) continue;
      if (!value) continue; // empty Disallow means allow everything
      rules.push({ allow: field === "allow", pattern: value });
    }
  }
  return rules;
}

function robotsAllows(rules: RobotsRule[], pathWithQuery: string): boolean {
  let best: RobotsRule | null = null;
  for (const rule of rules) {
    if (!robotsPatternMatches(rule.pattern, pathWithQuery)) continue;
    if (
      !best ||
      rule.pattern.length > best.pattern.length ||
      (rule.pattern.length === best.pattern.length && rule.allow && !best.allow)
    ) {
      best = rule;
    }
  }
  return best ? best.allow : true;
}

/* ── Fetching with per-hop SSRF validation ────────────────────────────── */

interface FetchedPage {
  requestedUrl: URL;
  finalUrl: URL;
  status: number;
  contentType: string;
  html: string;
  lastModified?: string;
  xRobotsTag: string;
  redirected: boolean;
}

async function fetchWithTimeout(rawUrl: string): Promise<Response> {
  const url = await assertPublicHttpUrl(rawUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CRAWL_LIMITS.timeoutMs);
  try {
    return await fetch(url.toString(), {
      method: "GET",
      redirect: "manual",
      signal: controller.signal,
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchPage(startUrl: URL): Promise<FetchedPage> {
  let current = startUrl;
  for (let hop = 0; hop <= 5; hop++) {
    let res: Response;
    try {
      res = await fetchWithTimeout(current.toString());
    } catch (err) {
      if (err instanceof UnsafeUrlError) throw err;
      throw new SiteCrawlError(`Could not reach ${current.toString()}. The site did not respond.`);
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) {
        return {
          requestedUrl: startUrl,
          finalUrl: current,
          status: res.status,
          contentType: res.headers.get("content-type") ?? "",
          html: "",
          xRobotsTag: res.headers.get("x-robots-tag") ?? "",
          redirected: !canonicalEquivalent(current, startUrl),
        };
      }
      if (hop === 5) throw new SiteCrawlError("Too many redirects while crawling the website.");
      const next = new URL(location, current);
      // Re-validate the redirect target before following (SSRF protection).
      await assertPublicHttpUrl(next.toString());
      current = next;
      continue;
    }

    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    const lastModifiedRaw = res.headers.get("last-modified");
    let lastModified: string | undefined;
    if (lastModifiedRaw) {
      const d = new Date(lastModifiedRaw);
      if (!Number.isNaN(d.getTime())) lastModified = d.toISOString();
    }

    const contentLength = Number(res.headers.get("content-length") ?? "");
    let html = "";
    if (
      res.status === 200 &&
      /text\/html|application\/xhtml\+xml/.test(contentType) &&
      !(Number.isFinite(contentLength) && contentLength > CRAWL_LIMITS.maxBodyBytes)
    ) {
      const text = await res.text();
      html = text.slice(0, CRAWL_LIMITS.maxBodyBytes);
    } else {
      // Drain/cancel body so the connection is released.
      try { await res.body?.cancel(); } catch { /* ignore */ }
    }

    return {
      requestedUrl: startUrl,
      finalUrl: current,
      status: res.status,
      contentType,
      html,
      lastModified,
      xRobotsTag: res.headers.get("x-robots-tag") ?? "",
      redirected: !canonicalEquivalent(current, startUrl),
    };
  }
  throw new SiteCrawlError("Too many redirects while crawling the website.");
}

async function loadRobots(siteUrl: URL): Promise<RobotsRule[]> {
  const robotsUrl = new URL("/robots.txt", siteUrl.origin).toString();
  try {
    const res = await fetchWithTimeout(robotsUrl);
    if (res.status !== 200) return [];
    const text = (await res.text()).slice(0, 500_000);
    return parseRobots(text);
  } catch {
    // No robots.txt (or unreachable) is not an error; default allow.
    return [];
  }
}

/* ── HTML inspection ──────────────────────────────────────────────────── */

function extractMetaRobots(html: string): string {
  const tags = html.match(/<meta\b[^>]*>/gi) ?? [];
  for (const tag of tags) {
    const name = tag.match(/\bname\s*=\s*["']?([^"'\s>]+)/i)?.[1]?.toLowerCase();
    if (name !== "robots" && name !== "googlebot") continue;
    const content = tag.match(/\bcontent\s*=\s*["']([^"']*)["']/i)?.[1];
    if (content) return content.toLowerCase();
  }
  return "";
}

function isNoindex(metaRobots: string, xRobotsHeader: string): boolean {
  const combined = `${metaRobots},${xRobotsHeader}`.toLowerCase();
  return /(?:^|[,\s])(?:noindex|none)(?:$|[,\s])/.test(combined);
}

function extractCanonical(html: string, base: URL): URL | null {
  const links = html.match(/<link\b[^>]*>/gi) ?? [];
  for (const tag of links) {
    const rel = tag.match(/\brel\s*=\s*["']([^"']*)["']/i)?.[1]?.toLowerCase() ?? "";
    if (!rel.split(/\s+/).includes("canonical")) continue;
    const href = tag.match(/\bhref\s*=\s*["']([^"']+)["']/i)?.[1];
    if (!href) continue;
    try {
      return new URL(decodeHtmlEntities(href), base);
    } catch {
      return null;
    }
  }
  return null;
}

function extractLinks(html: string, base: URL): URL[] {
  const out: URL[] = [];
  const re = /<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const raw = decodeHtmlEntities((m[1] ?? m[2] ?? m[3] ?? "").trim());
    if (!raw || raw.startsWith("#")) continue;
    if (/^(?:mailto|tel|javascript|data|sms):/i.test(raw)) continue;
    try {
      const u = new URL(raw, base);
      u.hash = "";
      out.push(u);
    } catch {
      // Ignore malformed links.
    }
  }
  return out;
}

function pageNameFromUrl(u: URL): string {
  const path = u.pathname.replace(/\/+$/, "");
  if (!path) return "Home";
  const last = path.split("/").filter(Boolean).pop() ?? "Home";
  return decodeURIComponent(last)
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .slice(0, 80);
}

/* ── XML building ─────────────────────────────────────────────────────── */

function escXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function buildSitemapXml(pages: SitemapPage[]): string {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
  ];
  for (const p of pages) {
    lines.push("  <url>");
    lines.push(`    <loc>${escXml(p.url)}</loc>`);
    if (p.lastmod && !Number.isNaN(new Date(p.lastmod).getTime())) {
      lines.push(`    <lastmod>${escXml(p.lastmod)}</lastmod>`);
    }
    lines.push("  </url>");
  }
  lines.push("</urlset>");
  return lines.join("\n");
}

/* ── Main crawl ───────────────────────────────────────────────────────── */

export async function crawlSiteForSitemap(websiteUrl: string): Promise<SitemapCrawlResult> {
  let start: URL;
  try {
    const raw = /^https?:\/\//i.test(websiteUrl) ? websiteUrl : `https://${websiteUrl}`;
    start = normalizeForOutput(await assertPublicHttpUrl(raw));
  } catch (err) {
    throw new SiteCrawlError(
      err instanceof UnsafeUrlError
        ? `This website URL is not allowed: ${err.message}`
        : `Invalid website URL: ${websiteUrl}`,
    );
  }
  start.hash = "";
  if (start.pathname === "") start.pathname = "/";

  const stats: SitemapCrawlStats = {
    discovered: 0,
    crawled: 0,
    included: 0,
    skippedNoindex: 0,
    skippedRedirect: 0,
    skippedBroken: 0,
    skippedNonHtml: 0,
    skippedCanonical: 0,
    skippedRobots: 0,
    skippedDuplicate: 0,
    skippedOutOfScope: 0,
    hitLimit: false,
  };

  // Fetch the homepage first so a dead/nonexistent website errors immediately
  // instead of silently producing an empty sitemap.
  let home: FetchedPage;
  try {
    home = await fetchPage(start);
  } catch (err) {
    if (err instanceof SiteCrawlError) throw err;
    throw new SiteCrawlError(`Could not crawl ${start.toString()}.`);
  }
  if (home.status < 200 || home.status >= 300) {
    throw new SiteCrawlError(
      `The website ${start.toString()} returned HTTP ${home.status} to our crawler. Fix the site or verify the URL and try again.`,
    );
  }
  if (!/text\/html|application\/xhtml\+xml/.test(home.contentType)) {
    throw new SiteCrawlError(
      `The website ${start.toString()} did not return an HTML page (content-type: ${home.contentType || "unknown"}).`,
    );
  }

  const siteAnchor = normalizeForOutput(home.finalUrl);
  const robots = await loadRobots(siteAnchor);

  const seenKeys = new Set<string>();
  const includedKeys = new Set<string>();
  const pages: SitemapPage[] = [];
  const queue: Array<{ url: URL; depth: number; isHome: boolean }> = [];

  const enqueue = (u: URL, depth: number, isHome = false) => {
    const clean = normalizeForOutput(u);
    clean.hash = "";
    if (!sameSite(clean, siteAnchor)) {
      stats.skippedOutOfScope++;
      return;
    }
    if (!isCrawlablePageUrl(clean)) return;
    const key = urlKey(clean);
    if (seenKeys.has(key)) {
      stats.skippedDuplicate++;
      return;
    }
    if (queue.length + seenKeys.size >= CRAWL_LIMITS.maxFetches) {
      stats.hitLimit = true;
      return;
    }
    seenKeys.add(key);
    stats.discovered++;
    queue.push({ url: clean, depth, isHome });
  };

  const homeRobotsAllowed = robotsAllows(robots, `${home.finalUrl.pathname}${home.finalUrl.search}`);
  if (!homeRobotsAllowed) {
    throw new SiteCrawlError(
      `The website's robots.txt disallows crawling ${home.finalUrl.pathname}. We cannot build an accurate sitemap without crawling it.`,
      "ROBOTS_BLOCKED",
    );
  }
  enqueue(home.finalUrl, 0, true);

  async function processOne(item: { url: URL; depth: number; isHome: boolean }): Promise<void> {
    let page: FetchedPage;
    try {
      page = await fetchPage(item.url);
    } catch {
      stats.skippedBroken++;
      return;
    }
    stats.crawled++;

    // Follow to the final URL if it was a redirect chain; never include the
    // redirecting URL itself (Google treats those as non-canonical).
    const finalUrl = normalizeForOutput(page.finalUrl);
    if (page.redirected) {
      stats.skippedRedirect++;
      if (page.status < 200 || page.status >= 300) return;
      if (!sameSite(finalUrl, siteAnchor)) return;
      if (!isCrawlablePageUrl(finalUrl)) return;
      if (!robotsAllows(robots, `${finalUrl.pathname}${finalUrl.search}`)) {
        stats.skippedRobots++;
        return;
      }
    }

    if (page.status < 200 || page.status >= 300) {
      stats.skippedBroken++;
      return;
    }
    if (!/text\/html|application\/xhtml\+xml/.test(page.contentType)) {
      stats.skippedNonHtml++;
      return;
    }

    const metaRobots = extractMetaRobots(page.html);
    const markup = page.html;
    if (isNoindex(metaRobots, page.xRobotsTag)) {
      stats.skippedNoindex++;
      // Still crawl links below only if not nofollow; simple conservative approach:
      // noindex pages are excluded from the sitemap regardless.
    } else {
      const canonical = extractCanonical(markup, finalUrl);
      if (canonical) {
        const canonClean = normalizeForOutput(canonical);
        const outOfScopeCanonical = !sameSite(canonClean, siteAnchor);
        if (outOfScopeCanonical || !canonicalEquivalent(canonClean, finalUrl)) {
          stats.skippedCanonical++;
        } else if (!includedKeys.has(urlKey(finalUrl))) {
          includedKeys.add(urlKey(finalUrl));
          pages.push({
            url: finalUrl.toString(),
            lastmod: page.lastModified,
            pageName: item.isHome ? "Home" : pageNameFromUrl(finalUrl),
          });
          stats.included++;
        }
      } else if (!includedKeys.has(urlKey(finalUrl))) {
        includedKeys.add(urlKey(finalUrl));
        pages.push({
          url: finalUrl.toString(),
          lastmod: page.lastModified,
          pageName: item.isHome ? "Home" : pageNameFromUrl(finalUrl),
        });
        stats.included++;
      }
    }

    if (item.depth >= CRAWL_LIMITS.maxDepth) return;
    if (pages.length >= CRAWL_LIMITS.maxUrls) {
      stats.hitLimit = true;
      return;
    }
    for (const link of extractLinks(markup, finalUrl)) {
      if (pages.length >= CRAWL_LIMITS.maxUrls) {
        stats.hitLimit = true;
        break;
      }
      const clean = normalizeForOutput(link);
      if (!sameSite(clean, siteAnchor)) continue;
      if (!isCrawlablePageUrl(clean)) continue;
      if (!robotsAllows(robots, `${clean.pathname}${clean.search}`)) {
        stats.skippedRobots++;
        continue;
      }
      enqueue(clean, item.depth + 1);
    }
  }

  // Bounded concurrency worker pool.
  while (queue.length > 0) {
    const batch = queue.splice(0, CRAWL_LIMITS.concurrency);
    await Promise.all(batch.map((item) => processOne(item)));
  }

  // The homepage should be first if it qualified.
  pages.sort((a, b) => {
    const ah = canonicalEquivalent(new URL(a.url), siteAnchor) ? 0 : 1;
    const bh = canonicalEquivalent(new URL(b.url), siteAnchor) ? 0 : 1;
    return ah - bh;
  });

  if (pages.length === 0) {
    throw new SiteCrawlError(
      "No indexable pages were found on the website. Check that the homepage is publicly accessible, returns HTTP 200, has no noindex tag and is not blocked by robots.txt.",
    );
  }

  return {
    siteUrl: siteAnchor.toString(),
    status: stats.hitLimit ? "partial" : "complete",
    pages,
    stats,
    xml: buildSitemapXml(pages),
  };
}
