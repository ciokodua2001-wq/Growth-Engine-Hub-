import { assertPublicHttpUrl, UnsafeUrlError } from "./urlSafety.js";

/**
 * Evidence retrieval + verification for competitor candidates.
 *
 * The discovery model only proposes CANDIDATES (a company name and a guessed
 * domain). Nothing it returns is treated as evidence. Evidence is retrieved by
 * fetching the public site under the SSRF guard and is only accepted as
 * "verified" when the page is:
 *   - reachable over public HTTP(S) with a readable HTML document,
 *   - not a parked / for-sale / placeholder / expired-domain page,
 *   - rich enough to describe a real business (not a stub or error page),
 *   - about the company that was proposed (brand identity match), and
 *   - relevant to this business's market vocabulary (when we have a corpus).
 *
 * A wrong candidate domain is corrected when the site itself redirects to, or
 * an alternate domain serves, a page that carries the same brand identity -
 * that page is the independent corroboration. No paid search/research API is
 * used; only existing public-web fetching.
 */
export type EvidenceStatus =
  | "verified"
  | "verified_corrected"
  | "unreachable"
  | "invalid_url"
  | "blocked"
  | "non_html"
  | "parked_domain"
  | "unrelated_redirect"
  | "insufficient_content"
  | "identity_mismatch"
  | "off_topic"
  | "unverified";

export interface CompetitorVerification {
  /** URL that was proposed by the model. */
  requestedUrl: string;
  /** URL the evidence was actually retrieved from (after redirects/correction). */
  url: string;
  status: EvidenceStatus;
  /** Customer-readable explanation of the verification outcome. */
  reason: string;
  httpStatus: number | null;
  domain: string | null;
  title: string | null;
  description: string | null;
  /** Retrieved page text excerpt (present only when the page was readable). */
  excerpt: string | null;
  wordCount: number;
  /** Set when a different domain was corroborated for this competitor. */
  correctedFrom: string | null;
  fetchedAt: string;
}

export interface VerificationContext {
  /** Proposed company name - used for the brand identity check. */
  name?: string | null;
  /** Market vocabulary corpus (this business's own site/analysis text). */
  marketCorpus?: string | null;
}

const FETCH_TIMEOUT_MS = 8_000;
const MAX_BYTES = 400_000;
const MAX_REDIRECTS = 4;
/** Below this many words the page cannot support any competitive claim. */
const MIN_WORDS = 120;
const MAX_DOMAIN_VARIANTS = 4;

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "your", "you", "our", "their", "are", "was", "were", "have",
  "has", "had", "not", "but", "all", "can", "will", "more", "most", "other", "into", "than", "then", "them", "they",
  "there", "here", "what", "when", "where", "which", "who", "how", "why", "been", "being", "also", "about", "over",
  "such", "very", "just", "like", "make", "made", "many", "much", "some", "any", "each", "both", "his", "her", "its",
  "one", "two", "get", "gets", "use", "used", "using", "new", "now", "out", "off", "per", "via", "etc", "www", "com",
  "http", "https", "html", "page", "home", "site", "website", "click", "read", "learn", "more", "contact", "menu",
  "login", "sign", "privacy", "policy", "terms", "cookie", "cookies", "rights", "reserved", "copyright",
]);

/** Phrases that identify a parked, for-sale, expired or placeholder page. */
const PARKED_PATTERNS: RegExp[] = [
  /\bdomain (?:is |may be )?for sale\b/i,
  /\bbuy this domain\b/i,
  /\bthis domain (?:is|may be) for sale\b/i,
  /\b(?:make an offer|inquire) (?:on|about) this domain\b/i,
  /\bdomain (?:has )?expired\b/i,
  /\bexpired domain\b/i,
  /\bparked (?:domain|page|free|by)\b/i,
  /\bdomain parking\b/i,
  /\bsedo\b/i,
  /\bafternic\b/i,
  /\bhugedomains\b/i,
  /\bdan\.com\b/i,
  /\bgodaddy auctions\b/i,
  /\b(?:this )?domain (?:name )?(?:is|may be) available\b/i,
  /\bwelcome to nginx\b/i,
  /\bapache2? ubuntu default page\b/i,
  /\biis windows server\b/i,
  /\bsite (?:is )?under construction\b/i,
  /\bcoming soon\b.*\b(?:website|site|page)\b/i,
  /\bdefault web ?page\b/i,
  /\bindex of \/\b/i,
  /\baccount suspended\b/i,
  /\bthis site can.t be reached\b/i,
];

const PLACEHOLDER_PATTERNS: RegExp[] = [
  /^\s*$/, // handled by word count
  /\bcoming soon\b/i,
  /\bunder construction\b/i,
  /\blaunching soon\b/i,
  /\bplaceholder\b/i,
];

function meta(html: string, names: string[]): string | null {
  for (const name of names) {
    const re = new RegExp(`<meta[^>]+(?:name|property)=["']${name}["'][^>]+content=["']([^"']*)["']`, "i");
    const m =
      html.match(re) ??
      html.match(new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:name|property)=["']${name}["']`, "i"));
    if (m?.[1]?.trim()) return m[1].trim();
  }
  return null;
}

export function htmlToText(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

function words(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9''-]{3,}/g) ?? [];
}

function significantTokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const w of words(text)) {
    const t = w.replace(/[''-]/g, "");
    if (t.length < 4 || STOPWORDS.has(t)) continue;
    out.add(t.slice(0, 6)); // light stemming: "lessons"/"lesson" collapse
  }
  return out;
}

function brandTokens(name: string | null | undefined): string[] {
  const raw = (name ?? "").toLowerCase();
  const base = raw.replace(/\b(?:ltd|limited|inc|llc|plc|gmbh|sa|bv|co|corp|company|group|ng|com|org)\b/g, " ").trim();
  return [...new Set(significantTokens(base))].filter((t) => t.length >= 3);
}

export function normalizeCandidateUrl(raw: string): string {
  const t = (raw ?? "").trim();
  if (!t) return "";
  return /^https?:\/\//i.test(t) ? t : `https://${t}`;
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.replace(/^www\./i, "").toLowerCase();
  } catch {
    return null;
  }
}

/** Candidate alternate domains for an unreachable/wrong candidate URL. */
export function domainVariants(rawUrl: string): string[] {
  const url = normalizeCandidateUrl(rawUrl);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return [];
  }
  const host = parsed.hostname.replace(/^www\./i, "").toLowerCase();
  const out = new Set<string>();
  const parts = host.split(".");
  const tld = parts[parts.length - 1];
  const registrable = parts.length >= 2 ? `${parts[parts.length - 2]}.${tld}` : host;

  // Common domain confusions for the target markets we serve.
  const tldPairs: Array<[string, string[]]> = [
    ["co", ["com", "com.ng", "ng", "org"]],
    ["com", ["com.ng", "ng", "co", "org"]],
    ["ng", ["com", "com.ng"]],
    ["com.ng", ["com", "ng"]],
    ["org", ["com", "org.ng"]],
    ["ng.com", ["com.ng", "com"]],
    ["net", ["com"]],
    ["io", ["com"]],
  ];
  for (const [from, tos] of tldPairs) {
    if (host.endsWith(`.${from}`) || host === from) {
      for (const to of tos) {
        const candidateHost = host.slice(0, host.length - from.length) + to;
        out.add(`https://${candidateHost}/`);
      }
    }
  }
  // www / non-www, and the bare registrable domain.
  out.add(`https://www.${host}/`);
  out.add(`https://${host}/`);
  if (registrable !== host) out.add(`https://${registrable}/`);
  out.delete(url);
  return [...out].slice(0, MAX_DOMAIN_VARIANTS + 4);
}

interface RawFetchOutcome {
  kind: "ok" | "http_error" | "network" | "blocked" | "non_html" | "too_many_redirects";
  httpStatus: number | null;
  finalUrl: string;
  html?: string;
}

async function fetchPage(rawUrl: string): Promise<RawFetchOutcome> {
  const url = normalizeCandidateUrl(rawUrl);
  let current: URL;
  try {
    current = await assertPublicHttpUrl(url);
  } catch (err) {
    return {
      kind: "blocked",
      httpStatus: null,
      finalUrl: url,
    };
  }

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    let response: Response;
    try {
      response = await fetch(current.toString(), {
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en;q=0.9,*;q=0.5",
        },
      });
    } catch {
      return { kind: "network", httpStatus: null, finalUrl: current.toString() };
    } finally {
      clearTimeout(timeout);
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) return { kind: "http_error", httpStatus: response.status, finalUrl: current.toString() };
      try {
        current = await assertPublicHttpUrl(new URL(location, current).toString());
      } catch {
        return { kind: "blocked", httpStatus: response.status, finalUrl: current.toString() };
      }
      continue;
    }

    if (!response.ok) return { kind: "http_error", httpStatus: response.status, finalUrl: current.toString() };
    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.includes("text/html") && !contentType.includes("application/xhtml")) {
      return { kind: "non_html", httpStatus: response.status, finalUrl: current.toString() };
    }
    try {
      const buf = await response.arrayBuffer();
      const html = Buffer.from(buf.slice(0, MAX_BYTES)).toString("utf-8");
      return { kind: "ok", httpStatus: response.status, finalUrl: current.toString(), html };
    } catch {
      return { kind: "network", httpStatus: response.status, finalUrl: current.toString() };
    }
  }
  return { kind: "too_many_redirects", httpStatus: null, finalUrl: current.toString() };
}

interface PageSignals {
  titleWords: string;
  textWords: number;
  text: string;
  parked: boolean;
  placeholder: boolean;
  identityMatch: boolean;
  relevanceOverlap: number;
  relevanceChecked: boolean;
}

function analysePage(html: string, ctx: VerificationContext, finalUrl: string): PageSignals {
  const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.trim() ?? "";
  const description = meta(html, ["description", "og:description", "twitter:description", "og:site_name"]) ?? "";
  const siteName = meta(html, ["og:site_name", "application-name"]) ?? "";
  const text = htmlToText(html);
  const textWordCount = (text.match(/\S+/g) ?? []).length;

  const haystack = `${title}\n${description}\n${siteName}\n${text}`.toLowerCase();
  const host = hostOf(finalUrl) ?? "";

  const parked =
    PARKED_PATTERNS.some((re) => re.test(haystack.slice(0, 1200))) ||
    (/for sale/i.test(title) && textWordCount < 400);
  const placeholder = textWordCount < MIN_WORDS || PLACEHOLDER_PATTERNS.some((re) => re.test(title));

  const brand = brandTokens(ctx.name);
  const identityMatch =
    brand.length === 0 ||
    brand.some((t) => host.replace(/[^a-z0-9]/g, "").includes(t) || haystack.includes(t));

  const market = ctx.marketCorpus ? significantTokens(ctx.marketCorpus) : new Set<string>();
  const page = significantTokens(`${title} ${description} ${text}`);
  let overlap = 0;
  for (const t of page) if (market.has(t)) overlap += 1;

  return {
    titleWords: title.toLowerCase(),
    textWords: textWordCount,
    text,
    parked,
    placeholder,
    identityMatch,
    relevanceOverlap: overlap,
    relevanceChecked: market.size >= 8,
  };
}

interface AssessedPage {
  outcome: RawFetchOutcome;
  signals?: PageSignals;
  status: EvidenceStatus;
  reason: string;
  title: string | null;
  description: string | null;
  excerpt: string | null;
  wordCount: number;
}

async function assessPage(url: string, ctx: VerificationContext): Promise<AssessedPage> {
  const outcome = await fetchPage(url);
  const empty = { title: null, description: null, excerpt: null, wordCount: 0 };

  if (outcome.kind === "blocked") {
    return { outcome, status: "invalid_url", reason: "The candidate URL is not a permitted public address (blocked by the SSRF guard).", ...empty };
  }
  if (outcome.kind === "network") {
    return { outcome, status: "unreachable", reason: "The site could not be reached during verification.", ...empty };
  }
  if (outcome.kind === "too_many_redirects") {
    return { outcome, status: "unrelated_redirect", reason: "The site redirected too many times to be verified.", ...empty };
  }
  if (outcome.kind === "http_error") {
    const status = outcome.httpStatus ?? 0;
    return {
      outcome,
      status: status === 403 || status === 429 ? "blocked" : "unreachable",
      reason:
        status === 403 || status === 429
          ? `The site refused automated verification (HTTP ${status}), so its content could not be confirmed.`
          : `The site returned HTTP ${status || "error"} during verification.`,
      ...empty,
    };
  }
  if (outcome.kind === "non_html") {
    return { outcome, status: "non_html", reason: "The candidate URL does not serve a readable website page.", ...empty };
  }

  const signals = analysePage(outcome.html ?? "", ctx, outcome.finalUrl);
  const title = (outcome.html ?? "").match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.trim() ?? null;
  const description = meta(outcome.html ?? "", ["description", "og:description", "twitter:description"]);
  const excerpt = signals.text.slice(0, 700) || null;
  const base = { title, description, excerpt, wordCount: signals.textWords };

  const requestedHost = hostOf(normalizeCandidateUrl(url));
  const finalHost = hostOf(outcome.finalUrl);

  if (signals.parked) {
    return { outcome, signals, status: "parked_domain", reason: "The domain serves a parked, for-sale or expired-domain page - not a real business site.", ...base };
  }
  if (requestedHost && finalHost && requestedHost !== finalHost && !signals.identityMatch) {
    return {
      outcome,
      signals,
      status: "unrelated_redirect",
      reason: `The URL redirected to an unrelated domain (${finalHost}) with no sign of the proposed company.`,
      ...base,
    };
  }
  if (signals.placeholder) {
    return {
      outcome,
      signals,
      status: "insufficient_content",
      reason: `The page carries too little readable content (${signals.textWords} words) to support any competitive finding.`,
      ...base,
    };
  }
  if (!signals.identityMatch) {
    return {
      outcome,
      signals,
      status: "identity_mismatch",
      reason: `The page does not appear to belong to "${ctx.name ?? "the proposed company"}" - the brand identity was not found on it.`,
      ...base,
    };
  }
  if (signals.relevanceChecked && signals.relevanceOverlap < 2) {
    return {
      outcome,
      signals,
      status: "off_topic",
      reason: "The site is reachable and identifiable but its content does not overlap this business's market vocabulary, so competitive relevance could not be confirmed.",
      ...base,
    };
  }
  return {
    outcome,
    signals,
    status: "verified",
    reason: `Verified from the live site (${signals.textWords} words retrieved${signals.relevanceOverlap ? `, ${signals.relevanceOverlap} market terms matched` : ""}).`,
    ...base,
  };
}

/**
 * Verify a proposed competitor URL. When the candidate domain cannot be
 * confirmed, alternate domains are checked and accepted ONLY if the resulting
 * page carries the same brand identity - that page corroborates the correction.
 */
export async function verifyCompetitorSite(
  rawUrl: string,
  ctx: VerificationContext = {},
): Promise<CompetitorVerification> {
  const requestedUrl = normalizeCandidateUrl(rawUrl);
  const fetchedAt = new Date().toISOString();
  if (!requestedUrl) {
    return {
      requestedUrl: rawUrl,
      url: rawUrl,
      status: "invalid_url",
      reason: "No website URL was proposed for this candidate.",
      httpStatus: null,
      domain: null,
      title: null,
      description: null,
      excerpt: null,
      wordCount: 0,
      correctedFrom: null,
      fetchedAt,
    };
  }

  let first: AssessedPage;
  try {
    await assertPublicHttpUrl(requestedUrl);
  } catch (err) {
    return {
      requestedUrl,
      url: requestedUrl,
      status: err instanceof UnsafeUrlError ? "invalid_url" : "unreachable",
      reason: "The candidate URL is not a permitted public address.",
      httpStatus: null,
      domain: null,
      title: null,
      description: null,
      excerpt: null,
      wordCount: 0,
      correctedFrom: null,
      fetchedAt,
    };
  }

  first = await assessPage(requestedUrl, ctx);

  const build = (assessed: AssessedPage, url: string, status: EvidenceStatus, correctedFrom: string | null): CompetitorVerification => ({
    requestedUrl,
    url,
    status,
    reason: assessed.reason,
    httpStatus: assessed.outcome.httpStatus,
    domain: hostOf(url),
    title: assessed.title,
    description: assessed.description,
    excerpt: assessed.excerpt,
    wordCount: assessed.wordCount,
    correctedFrom,
    fetchedAt,
  });

  if (first.status === "verified") {
    const redirected = hostOf(first.outcome.finalUrl) && hostOf(first.outcome.finalUrl) !== hostOf(requestedUrl);
    return build(
      first,
      first.outcome.finalUrl,
      redirected ? "verified_corrected" : "verified",
      redirected ? requestedUrl : null,
    );
  }

  // Only attempt domain correction when the identity itself is still unproven
  // (unreachable / wrong domain), never to rescue a parked or empty page.
  const correctable: EvidenceStatus[] = ["unreachable", "non_html", "identity_mismatch", "unrelated_redirect", "invalid_url"];
  if (correctable.includes(first.status)) {
    for (const variant of domainVariants(requestedUrl)) {
      const assessed = await assessPage(variant, ctx);
      if (assessed.status === "verified") {
        return build(
          assessed,
          assessed.outcome.finalUrl,
          "verified_corrected",
          requestedUrl,
        );
      }
    }
  }

  return build(first, first.outcome.finalUrl || requestedUrl, first.status, null);
}

/** Verified evidence is the only evidence allowed to support competitive claims. */
/**
 * Evidence-backed means the status says verified AND the record carries the
 * verification that produced it. Records written before evidence-first
 * verification have no verificationReason and are therefore NOT evidence-backed,
 * even if the old code marked them "verified".
 */
export function isEvidenceBacked(c: {
  evidenceStatus?: string | null;
  verificationReason?: string | null;
}): boolean {
  return isVerifiedEvidence(c.evidenceStatus) && Boolean((c.verificationReason ?? "").trim());
}

export function isVerifiedEvidence(status: string | null | undefined): boolean {
  return status === "verified" || status === "verified_corrected";
}
