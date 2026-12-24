import { fetchWebsiteContent } from "./websiteFetcher.js";

/**
 * Future-extensible source registry. Adding a new platform is a code-only
 * change (add it here + a retriever in ingestSource) - no schema migration,
 * because business_sources.source_type is a plain text column.
 */
export const SOURCE_TYPES = [
  "website",
  "instagram",
  "facebook",
  "tiktok",
  "whatsapp",
  "youtube",
  "linkedin",
  "manual",
] as const;

export type SourceType = (typeof SOURCE_TYPES)[number];

export const MIN_GROUNDING_CHARS = 20;

export interface SourceInput {
  sourceType: SourceType;
  /** Used only for sourceType === "website". */
  websiteUrl?: string | null;
  /** Canonical URL/handle for social sources. */
  sourceUrl?: string | null;
  /** User-provided text (always allowed, never fabricated). */
  declaredContent?: string | null;
}

export interface RetrievedSource {
  sourceType: SourceType;
  sourceUrl: string | null;
  declaredContent: string | null;
  retrievedContent: string | null;
  retrievalMethod: "none" | "http_fetch" | "meta_graph_api";
  retrievedAt: Date | null;
  title: string | null;
  metaDescription: string | null;
  text: string;
  /** Retrieved content was too thin to support reliable intelligence. */
  thinContent?: boolean;
  /** Why retrieval produced no content (never silently swallowed). */
  retrievalError?: string | null;
}

export function detectSocialPlatformUrl(url: string): SourceType | null {
  const lower = url.toLowerCase();
  if (lower.includes("facebook.com") || lower.includes("fb.com")) return "facebook";
  if (lower.includes("instagram.com")) return "instagram";
  if (lower.includes("tiktok.com")) return "tiktok";
  if (lower.includes("youtube.com") || lower.includes("youtu.be")) return "youtube";
  if (lower.includes("linkedin.com")) return "linkedin";
  return null;
}

/**
 * Ingests a single source into a normalized RetrievedSource.
 *
 * - website: reuses the existing website fetcher. If the URL is a social profile
 *   URL (e.g. Facebook/Instagram/TikTok), automatically re-classifies sourceType
 *   to match that social platform. On fetch error, gracefully falls back to declared
 *   content and marks retrievalMethod "none" (never invents content).
 * - instagram/facebook/tiktok/whatsapp/youtube/linkedin/manual: manual declared
 *   content or OpenGraph retrieval. Authorized Meta Graph API reads are handled
 *   via metaProfileRetrieval.
 */
export async function ingestSource(input: SourceInput): Promise<RetrievedSource> {
  if (input.sourceType === "website" && input.websiteUrl) {
    const detectedType = detectSocialPlatformUrl(input.websiteUrl) ?? "website";
    try {
      const site = await fetchWebsiteContent(input.websiteUrl);
      return {
        sourceType: detectedType,
        sourceUrl: site.url,
        declaredContent: input.declaredContent ?? null,
        retrievedContent: site.text,
        retrievalMethod: "http_fetch",
        retrievedAt: new Date(),
        title: site.title,
        metaDescription: site.metaDescription,
        text: site.text,
        thinContent: site.thinContent,
        retrievalError: null,
      };
    } catch (err) {
      return {
        sourceType: detectedType,
        sourceUrl: input.websiteUrl,
        declaredContent: input.declaredContent ?? null,
        retrievedContent: null,
        retrievalMethod: "none",
        retrievedAt: null,
        title: null,
        metaDescription: null,
        text: input.declaredContent ?? "",
        thinContent: false,
        retrievalError: err instanceof Error ? err.message : "Website retrieval failed",
      };
    }
  }

  // Social and manual sources: manual declared content or provided URL.
  return {
    sourceType: input.sourceType,
    sourceUrl: input.sourceUrl ?? null,
    declaredContent: input.declaredContent ?? null,
    retrievedContent: null,
    retrievalMethod: "none",
    retrievedAt: null,
    title: null,
    metaDescription: null,
    text: input.declaredContent ?? "",
  };
}

/**
 * Merges retrieved sources into the single { title, metaDescription, text }
 * shape consumed by analyzeBusinessWithAi(), so the existing 14-field pipeline
 * is reused unchanged regardless of how many sources grounded the analysis.
 */
export function buildGroundingText(sources: RetrievedSource[]): {
  title: string | null;
  metaDescription: string | null;
  text: string;
  /** Retrieved content was too thin to support reliable intelligence. */
  thinContent?: boolean;
  /** Why retrieval produced no content (never silently swallowed). */
  retrievalError?: string | null;
} {
  const withText = sources.filter((s) => s.text && s.text.trim().length > 0);
  const title = withText.find((s) => s.title)?.title ?? null;
  const metaDescription = withText.find((s) => s.metaDescription)?.metaDescription ?? null;
  const text = withText.map((s) => s.text).join("\n\n").trim();
  return { title, metaDescription, text };
}

/** Blocks AI analysis when there is no usable grounding content. */
export function isSufficientGrounding(text: string): boolean {
  return text.trim().length >= MIN_GROUNDING_CHARS;
}

/**
 * Hard cap on the combined grounding text so multi-source analysis cannot blow
 * past AI token limits (and therefore cost) as sources are added.
 */
export const MAX_TOTAL_GROUNDING_CHARS = 30000;

/** Cap the merged grounding text before it reaches the AI prompt. */
export function capGroundingText(text: string): string {
  if (text.length <= MAX_TOTAL_GROUNDING_CHARS) return text;
  return text.slice(0, MAX_TOTAL_GROUNDING_CHARS) + "\n\n[content truncated at limit]";
}

/** De-duplicate sources by (sourceType, sourceUrl) preserving first occurrence. */
export function dedupeSources(sources: RetrievedSource[]): RetrievedSource[] {
  const seen = new Set<string>();
  const out: RetrievedSource[] = [];
  for (const s of sources) {
    const key = `${s.sourceType}::${s.sourceUrl ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out;
}

/**
 * Build a RetrievedSource from a persisted ledger row's DECLARED content only.
 * Used for secondary social/manual sources during multi-source analysis; the
 * retrieval fields remain null so provenance stays honest (nothing fabricated).
 */
export function retrievedSourceFromDeclared(
  sourceType: SourceType,
  sourceUrl: string | null,
  declaredContent: string | null,
): RetrievedSource {
  return {
    sourceType,
    sourceUrl: sourceUrl ?? null,
    declaredContent: declaredContent ?? null,
    retrievedContent: null,
    retrievalMethod: "none",
    retrievedAt: null,
    title: null,
    metaDescription: null,
    text: declaredContent ?? "",
  };
}
