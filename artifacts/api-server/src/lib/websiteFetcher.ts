import { assertPublicHttpUrl } from "./urlSafety.js";
const FETCH_TIMEOUT_MS = 12_000;
const MAX_HTML_BYTES = 1_500_000;
const MAX_TEXT_CHARS = 12_000;
const MIN_TEXT_CHARS = 10;
/** Below this many extracted characters the page is disclosed as "thin" so the
 *  analysis tells the customer (and the model) that context was limited. */
const THIN_TEXT_CHARS = 500;
const BLOCK_PAGE_RETRIES = 2;
const BLOCK_PAGE_RETRY_DELAY_MS = 1_500;

const FALLBACK_PATHS = ["/about", "/company", "/services", "/product", "/home", "/about-us"];

/** Same-origin links whose path suggests real business/offer content. Used to
 *  recover substance from JavaScript-rendered sites instead of stopping at the
 *  meta description (previously a 320-char SPA snapshot lost the whole market). */
const KEY_PAGE_PATTERN =
  /(about|who-we-are|company|service|services|product|products|solution|solutions|platform|pricing|plans|curriculum|courses?|programs?|features)/i;
const MAX_DISCOVERED_PAGES = 4;

/** JSON-LD keys that carry real business/market facts (not boilerplate). */
const STRUCTURED_KEY_PATTERN =
  /^(name|legalName|alternateName|description|slogan|areaServed|address|addressCountry|addressRegion|addressLocality|streetAddress|postalCode|telephone|email|knowsAbout|knowsLanguage|serviceType|educationalLevel|audience|audienceType|offers|price|priceRange|priceCurrency|provider|brand|industry|category|keywords|curriculum|availableLanguage)$/i;

const SOCIAL_DOMAINS = [
  "facebook.com",
  "fb.com",
  "instagram.com",
  "tiktok.com",
  "youtube.com",
  "youtu.be",
  "linkedin.com",
  "twitter.com",
  "x.com",
];

function isSocialDomain(origin: string): boolean {
  const host = origin.toLowerCase();
  return SOCIAL_DOMAINS.some((d) => host.includes(d));
}

// Signals of anti-bot challenges, virtual queues, and maintenance pages.
// Kept specific enough to avoid false positives on legitimate business copy.
const BLOCK_PAGE_PATTERNS: RegExp[] = [
  /hang tight/i,
  /routing to checkout/i,
  /waiting room/i,
  /you are (?:in )?(?:a )?queue/i,
  /sit tight/i,
  /just a moment/i,
  /checking your browser/i,
  /enable javascript and cookies/i,
  /verify (?:that )?you are (?:a )?human/i,
  /access denied/i,
  /performing a security check/i,
  /under(?:going)? maintenance/i,
  /maintenance mode/i,
  /temporarily unavailable/i,
  /down for maintenance/i,
  /ddos protection/i,
  /too many requests/i,
];

export function isBlockPage(...signals: Array<string | null | undefined>): boolean {
  const haystack = signals.filter((s): s is string => Boolean(s)).join(" ");
  return BLOCK_PAGE_PATTERNS.some((re) => re.test(haystack));
}

export class WebsiteFetchError extends Error {}

function normalizeUrl(input: string): string {
  const trimmed = input.trim();
  if (!/^https?:\/\//i.test(trimmed)) {
    return `https://${trimmed}`;
  }
  return trimmed;
}

function extractTag(html: string, tag: string): string | null {
  const match = html.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"));
  return match ? match[1].trim() : null;
}

function extractMeta(html: string, ...attrs: string[]): string | null {
  for (const attr of attrs) {
    const m = html.match(
      new RegExp(`<meta[^>]+(?:name|property)=["']${attr}["'][^>]+content=["']([^"']*)["']`, "i"),
    ) ?? html.match(
      new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:name|property)=["']${attr}["']`, "i"),
    );
    if (m?.[1]?.trim()) return m[1].trim();
  }
  return null;
}

function htmlToText(html: string): string {
  const withoutNonContent = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ");

  return withoutNonContent
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Structured data (schema.org JSON-LD) is real, machine-readable business copy
 * that sites publish for search engines. For SPAs it is often the ONLY place
 * geography (areaServed) and the offer description survive in the raw HTML, so
 * it must be read rather than stripped with the other <script> tags.
 */
export function extractStructuredData(html: string): string {
  const facts: string[] = [];
  const scriptRe = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  while ((m = scriptRe.exec(html)) !== null) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(m[1].trim());
    } catch {
      continue;
    }
    const walk = (node: unknown, depth: number, inheritedKey?: string): void => {
      if (depth > 6 || facts.length > 60) return;
      if (Array.isArray(node)) {
        for (const item of node) walk(item, depth + 1, inheritedKey);
        return;
      }
      if (typeof node === "string" || typeof node === "number") {
        if (inheritedKey && STRUCTURED_KEY_PATTERN.test(inheritedKey) && String(node).trim()) {
          facts.push(`${inheritedKey}: ${String(node).trim()}`);
        }
        return;
      }
      if (node && typeof node === "object") {
        for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
          if (typeof value === "string" || typeof value === "number") {
            if (STRUCTURED_KEY_PATTERN.test(key) && String(value).trim()) {
              facts.push(`${key}: ${String(value).trim()}`);
            }
          } else {
            // Arrays of primitives keep the matching parent key (e.g. knowsAbout: [...]).
            walk(value, depth + 1, STRUCTURED_KEY_PATTERN.test(key) ? key : undefined);
          }
        }
      }
    };
    walk(parsed, 0);
  }
  const unique = [...new Set(facts)];
  return unique.length ? `Structured data: ${unique.join("; ")}` : "";
}

/** <noscript> content is static fallback copy for JS-heavy sites - real text. */
export function extractNoscriptText(html: string): string {
  const blocks: string[] = [];
  const re = /<noscript[^>]*>([\s\S]*?)<\/noscript>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const text = decodeEntities(m[1].replace(/<[^>]+>/g, " "));
    if (text.length > 20) blocks.push(text);
  }
  return blocks.join(" ").slice(0, 1500);
}

/** Same-origin links likely to hold products/services/about content. */
export function discoverKeyPages(html: string, origin: string): string[] {
  const found: string[] = [];
  const hrefRe = /href=["']([^"'#]+)["']/gi;
  let m: RegExpExecArray | null;
  while ((m = hrefRe.exec(html)) !== null) {
    let abs: URL;
    try {
      abs = new URL(m[1], origin);
    } catch {
      continue;
    }
    if (abs.origin !== origin) continue;
    if (!KEY_PAGE_PATTERN.test(abs.pathname)) continue;
    if (abs.pathname === "/") continue;
    const clean = `${abs.origin}${abs.pathname}`;
    if (!found.includes(clean)) found.push(clean);
    if (found.length >= MAX_DISCOVERED_PAGES) break;
  }
  return found;
}

async function fetchHtml(url: string): Promise<string | null> {
  let current = url;
  for (let hop = 0; hop <= 3; hop++) {
    try {
      await assertPublicHttpUrl(current);
    } catch {
      return null;
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    let response: Response;
    try {
      response = await fetch(current, {
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.5",
        },
      });
    } catch {
      return null;
    } finally {
      clearTimeout(timeout);
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) return null;
      try {
        current = new URL(location, current).toString();
      } catch {
        return null;
      }
      continue;
    }
    if (!response.ok) return null;
    const ct = response.headers.get("content-type") ?? "";
    if (!ct.includes("text/html") && !ct.includes("application/xhtml")) return null;
    try {
      const buffer = await response.arrayBuffer();
      return Buffer.from(buffer.slice(0, MAX_HTML_BYTES)).toString("utf-8");
    } catch {
      return null;
    }
  }
  return null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface FetchedWebsite {
  url: string;
  title: string | null;
  metaDescription: string | null;
  text: string;
  /** True when the extracted context is too small to support reliable
   *  intelligence (e.g. an SPA exposing only a meta description). */
  thinContent: boolean;
}

export async function fetchWebsiteContent(rawUrl: string): Promise<FetchedWebsite> {
  const url = normalizeUrl(rawUrl);
  const origin = new URL(url).origin;

  let html: string | null = null;
  let usedUrl = url;

  html = await fetchHtml(url);
  if (!html) {
    throw new WebsiteFetchError(`Could not reach ${url}: connection refused or network error`);
  }

  let title = extractTag(html, "title") ?? extractMeta(html, "og:title", "twitter:title");
  let metaDescription = extractMeta(html, "description", "og:description", "twitter:description");
  const keywords = extractMeta(html, "keywords");
  const siteName = extractMeta(html, "og:site_name");

  const bodyMatch = html.match(/<body[\s\S]*?>([\s\S]*)<\/body>/i);
  const structuredData = [extractStructuredData(html), extractNoscriptText(html)].filter(Boolean).join(" ");
  let bodyText = [structuredData, htmlToText(bodyMatch ? bodyMatch[1] : html)].filter(Boolean).join(" ").trim();
  const discoveredPages = discoverKeyPages(html, origin);

  // ── Anti-bot / queue / maintenance recovery ───────────────────────────
  if (isBlockPage(title, bodyText.slice(0, 2000))) {
    // 1) Retry the main URL - virtual queues often clear within a second or two.
    for (let attempt = 0; attempt < BLOCK_PAGE_RETRIES; attempt++) {
      await sleep(BLOCK_PAGE_RETRY_DELAY_MS);
      const retried = await fetchHtml(url);
      if (!retried) continue;
      const rBody = retried.match(/<body[\s\S]*?>([\s\S]*)<\/body>/i);
      const rText = htmlToText(rBody ? rBody[1] : retried);
      const rTitle = extractTag(retried, "title") ?? extractMeta(retried, "og:title", "twitter:title");
      if (!isBlockPage(rTitle, rText.slice(0, 2000))) {
        html = retried;
        title = rTitle;
        metaDescription = extractMeta(retried, "description", "og:description", "twitter:description");
        bodyText = rText;
        break;
      }
    }

    // 2) If still blocked, try fallback paths for real content.
    if (isBlockPage(title, bodyText.slice(0, 2000)) && !isSocialDomain(origin)) {
      const extras: string[] = [];
      let recoveredTitle: string | null = null;
      let recoveredDescription: string | null = null;
      for (const path of FALLBACK_PATHS) {
        if (extras.join(" ").length > 3000) break;
        const fallbackHtml = await fetchHtml(`${origin}${path}`);
        if (!fallbackHtml) continue;
        const fb = fallbackHtml.match(/<body[\s\S]*?>([\s\S]*)<\/body>/i);
        const fbText = htmlToText(fb ? fb[1] : fallbackHtml);
        const fbTitle = extractTag(fallbackHtml, "title") ?? extractMeta(fallbackHtml, "og:title", "twitter:title");
        if (fbText.length > 100 && !isBlockPage(fbTitle, fbText.slice(0, 2000))) {
          extras.push(fbText.slice(0, 2000));
          usedUrl = `${origin}${path}`;
          if (!recoveredTitle && fbTitle) recoveredTitle = fbTitle;
          if (!recoveredDescription) {
            recoveredDescription = extractMeta(fallbackHtml, "description", "og:description", "twitter:description");
          }
        }
      }
      if (extras.length) {
        bodyText = extras.join(" ").trim();
        if (recoveredTitle) title = recoveredTitle;
        if (recoveredDescription) metaDescription = recoveredDescription;
      }
    }
  }

  // If body text is thin (JS SPA), try a few fallback pages and accumulate text
  if (bodyText.length < 300 && !isSocialDomain(origin)) {
    const extras: string[] = [];
    for (const target of [...discoveredPages, ...FALLBACK_PATHS.map((path) => `${origin}${path}`)]) {
      if (extras.join(" ").length > 3000) break;
      const fallbackHtml = await fetchHtml(target);
      if (!fallbackHtml) continue;
      const fb = fallbackHtml.match(/<body[\s\S]*?>([\s\S]*)<\/body>/i);
      const fbStructured = [extractStructuredData(fallbackHtml), extractNoscriptText(fallbackHtml)].filter(Boolean).join(" ");
      const fbText = [fbStructured, htmlToText(fb ? fb[1] : fallbackHtml)].filter(Boolean).join(" ").trim();
      if (fbText.length > 100) {
        extras.push(fbText.slice(0, 2000));
        usedUrl = target;
      }
    }
    if (extras.length) {
      bodyText = [bodyText, ...extras].join(" ").trim();
    }
  }

  // Build a rich text blob from all available signals
  const signals: string[] = [];
  if (siteName) signals.push(`Site: ${siteName}`);
  if (title) signals.push(`Title: ${title}`);
  if (metaDescription) signals.push(`Description: ${metaDescription}`);
  if (keywords) signals.push(`Keywords: ${keywords}`);
  if (bodyText) signals.push(bodyText);

  const text = signals.join("\n").slice(0, MAX_TEXT_CHARS);

  // Still a block page after recovery attempts → fail loudly instead of
  // feeding the AI a queue/anti-bot page as business intelligence.
  if (isBlockPage(title, bodyText.slice(0, 2000))) {
    throw new WebsiteFetchError(
      `${url} is showing an anti-bot, queue, or maintenance page and could not be read. Try entering your business details manually.`,
    );
  }

  if (text.length < MIN_TEXT_CHARS) {
    throw new WebsiteFetchError(
      `${url} returned almost no readable text content. The site may be entirely JavaScript-rendered. Try entering your business details manually.`,
    );
  }

  return {
    url: usedUrl,
    title,
    metaDescription,
    text,
    thinContent: text.length < THIN_TEXT_CHARS,
  };
}
