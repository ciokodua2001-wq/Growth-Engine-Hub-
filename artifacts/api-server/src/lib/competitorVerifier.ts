import { assertPublicHttpUrl, UnsafeUrlError } from "./urlSafety.js";

/**
 * Evidence verification for competitor URLs proposed by the model.
 *
 * No paid research API is used: the model proposes candidates, and we confirm
 * each one exists by fetching its public website. A URL that is malformed,
 * blocked by the SSRF guard, unreachable or serves no readable page is reported
 * as unverified evidence - never silently presented as fact.
 */
export type EvidenceStatus = "verified" | "unreachable" | "invalid_url" | "unverified";

export interface CompetitorVerification {
  url: string;
  status: EvidenceStatus;
  title: string | null;
  summary: string | null;
}

const VERIFY_TIMEOUT_MS = 8_000;
const MAX_BYTES = 300_000;
const MAX_REDIRECTS = 3;

function meta(html: string, names: string[]): string | null {
  for (const name of names) {
    const re = new RegExp(
      `<meta[^>]+(?:name|property)=["']${name}["'][^>]+content=["']([^"']*)["']`,
      "i",
    );
    const m = html.match(re) ?? html.match(new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:name|property)=["']${name}["']`, "i"));
    if (m?.[1]?.trim()) return m[1].trim();
  }
  return null;
}

function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeCandidateUrl(raw: string): string {
  const t = raw.trim();
  if (!t) return "";
  return /^https?:\/\//i.test(t) ? t : `https://${t}`;
}

export async function verifyCompetitorSite(rawUrl: string): Promise<CompetitorVerification> {
  const url = normalizeCandidateUrl(rawUrl);
  if (!url) return { url: rawUrl, status: "invalid_url", title: null, summary: null };

  let current: URL;
  try {
    current = await assertPublicHttpUrl(url);
  } catch (err) {
    return {
      url,
      status: err instanceof UnsafeUrlError ? "invalid_url" : "unreachable",
      title: null,
      summary: null,
    };
  }

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), VERIFY_TIMEOUT_MS);
    let response: Response;
    try {
      response = await fetch(current.toString(), {
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
        },
      });
    } catch {
      return { url, status: "unreachable", title: null, summary: null };
    } finally {
      clearTimeout(timeout);
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) return { url, status: "unreachable", title: null, summary: null };
      try {
        current = await assertPublicHttpUrl(new URL(location, current).toString());
      } catch {
        return { url, status: "invalid_url", title: null, summary: null };
      }
      continue;
    }

    if (!response.ok) return { url, status: "unreachable", title: null, summary: null };
    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.includes("text/html") && !contentType.includes("application/xhtml")) {
      return { url, status: "unreachable", title: null, summary: null };
    }

    let html: string;
    try {
      const buf = await response.arrayBuffer();
      html = Buffer.from(buf.slice(0, MAX_BYTES)).toString("utf-8");
    } catch {
      return { url, status: "unreachable", title: null, summary: null };
    }

    const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.trim() ?? null;
    const description = meta(html, ["description", "og:description", "twitter:description"]);
    const bodySnippet = htmlToText(html).slice(0, 240);
    const summaryParts = [title, description, bodySnippet].filter(Boolean);
    return {
      url: current.toString(),
      status: "verified",
      title,
      summary: summaryParts.join(" - ").slice(0, 400) || null,
    };
  }
  return { url, status: "unreachable", title: null, summary: null };
}
