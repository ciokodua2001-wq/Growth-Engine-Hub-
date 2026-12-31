import { and, desc, eq } from "drizzle-orm";
import { db } from "@workspace/db";
import { projectsTable, seoBlogPostsTable, seoComparisonPagesTable, socialPostsTable } from "@workspace/db";

/**
 * Publication traceability for generated SEO content.
 *
 * Three states are deliberately kept separate, because they are different facts:
 *   generated  -> the row exists (seo_blog_posts / seo_comparison_pages / social_posts)
 *   published  -> the customer recorded a live URL where the content actually went
 *   verified   -> a live fetch of that URL returned 2xx and contained the content
 *   indexed    -> only reported when a connected source (Search Console) says so
 *
 * Generated content is NEVER presented as published without a recorded URL, and
 * "verified" is only set by an actual live check.
 */

export type PublicationStatus =
  | "draft"
  | "ready_to_publish"
  | "published"
  | "verified"
  | "failed"
  | "unverified";

export type PublicationKind = "blog_post" | "comparison_page" | "social_post";

export interface PublicationEntry {
  key: string;
  id: number;
  kind: PublicationKind;
  typeLabel: string;
  title: string;
  keyword: string | null;
  intendedDestination: string;
  platform: string | null;
  status: PublicationStatus;
  statusLabel: string;
  publishedAt: string | null;
  liveUrl: string | null;
  verified: boolean;
  verifiedAt: string | null;
  verificationNote: string | null;
  indexStatus: "unknown" | "submitted" | "indexed" | "not_indexed";
  indexNote: string;
  indexCheckedAt: string | null;
  autoPublishAvailable: boolean;
  publishInstructions: string;
}

const STATUS_LABEL: Record<PublicationStatus, string> = {
  draft: "Draft (generated, not published)",
  ready_to_publish: "Ready to publish",
  published: "Published URL recorded (not yet verified)",
  verified: "Verified live",
  failed: "Publishing failed",
  unverified: "Unverified (no proof of publication)",
};

export interface RegisterBlogPostRow {
  id: number;
  title: string;
  keyword: string | null;
  status: string;
  publicationStatus: string | null;
  destination: string | null;
  publishedUrl: string | null;
  publishedAt: Date | null;
  verifiedAt: Date | null;
  verificationNote: string | null;
  indexStatus: string | null;
  indexCheckedAt: Date | null;
  createdAt: Date;
}

export interface RegisterComparisonRow {
  id: number;
  title: string;
  slug: string;
  competitor: string;
  publicationStatus: string | null;
  destination: string | null;
  publishedUrl: string | null;
  publishedAt: Date | null;
  verifiedAt: Date | null;
  verificationNote: string | null;
  indexStatus: string | null;
  indexCheckedAt: Date | null;
  createdAt: Date;
}

export interface RegisterSocialRow {
  id: number;
  platform: string;
  caption: string;
  status: string;
  publishedAt: Date | null;
  externalPostId: string | null;
  createdAt: Date;
}

function iso(d: Date | null | undefined): string | null {
  return d ? new Date(d).toISOString() : null;
}

/**
 * Publication state for a page/blog row, derived only from evidence:
 *  - a verification timestamp -> "verified"
 *  - a recorded URL          -> "published" (or "failed" if explicitly marked)
 *  - a row marked published/verified in storage but with NO url -> "unverified"
 *    (storage flags alone are never treated as proof of publication)
 */
export function derivePublicationStatus(row: {
  publicationStatus: string | null;
  publishedUrl: string | null;
  verifiedAt: Date | null;
}): PublicationStatus {
  const recorded = (row.publicationStatus ?? "draft").toLowerCase();
  if (row.verifiedAt) return "verified";
  if (recorded === "failed") return "failed";
  if (row.publishedUrl) return "published";
  if (recorded === "published" || recorded === "verified") return "unverified";
  if (recorded === "ready_to_publish") return "ready_to_publish";
  return "draft";
}

function indexInfo(row: { indexStatus: string | null; indexCheckedAt: Date | null }): {
  indexStatus: PublicationEntry["indexStatus"];
  indexNote: string;
  indexCheckedAt: string | null;
} {
  const s = (row.indexStatus ?? "unknown").toLowerCase();
  const indexStatus: PublicationEntry["indexStatus"] =
    s === "submitted" || s === "indexed" || s === "not_indexed" ? s : "unknown";
  return {
    indexStatus,
    indexNote:
      indexStatus === "unknown"
        ? "Search indexing is unknown: no Search Console property is connected for this project."
        : indexStatus === "indexed"
          ? "Reported as indexed by a connected source."
          : indexStatus === "not_indexed"
            ? "Reported as not indexed by a connected source."
            : "Submitted for indexing (not yet confirmed as indexed).",
    indexCheckedAt: iso(row.indexCheckedAt),
  };
}

/** Absolute URL on the project's own website, when a path/slug is known. */
export function siteUrl(websiteUrl: string | null | undefined, path = ""): string | null {
  const raw = (websiteUrl ?? "").trim();
  if (!raw) return null;
  const base = /^https?:\/\//i.test(raw) ? raw.replace(/\/+$/, "") : `https://${raw.replace(/\/+$/, "")}`;
  if (!path) return base;
  return `${base}/${path.replace(/^\/+/, "")}`;
}

const SEO_PUBLISH_INSTRUCTIONS =
  "GrowthForge generates and exports this content but does not publish to your website automatically. " +
  "Upload/publish it on your site (or your CMS), then paste the live URL here to record and verify publication.";

const SOCIAL_PUBLISH_INSTRUCTIONS =
  "Use Publish in Social Media to post through a connected account, or publish manually on the platform and record the live URL.";

export function buildPublicationRegister(input: {
  websiteUrl: string | null;
  blogPosts: RegisterBlogPostRow[];
  comparisonPages: RegisterComparisonRow[];
  socialPosts: RegisterSocialRow[];
}): PublicationEntry[] {
  const entries: PublicationEntry[] = [];
  const site = input.websiteUrl ?? null;

  for (const p of input.blogPosts) {
    const status = derivePublicationStatus(p);
    const index = indexInfo(p);
    entries.push({
      key: `blog_post:${p.id}`,
      id: p.id,
      kind: "blog_post",
      typeLabel: "Blog post",
      title: p.title,
      keyword: p.keyword,
      intendedDestination: p.destination || site || "Not set",
      platform: p.destination || (site ? new URL(siteUrl(site)!).host : null),
      status,
      statusLabel: STATUS_LABEL[status],
      publishedAt: iso(p.publishedAt),
      liveUrl: p.publishedUrl,
      verified: Boolean(p.verifiedAt),
      verifiedAt: iso(p.verifiedAt),
      verificationNote: p.verificationNote,
      ...index,
      autoPublishAvailable: false,
      publishInstructions: SEO_PUBLISH_INSTRUCTIONS,
    });
  }

  for (const c of input.comparisonPages) {
    const status = derivePublicationStatus(c);
    const index = indexInfo(c);
    const expected = siteUrl(site, `compare/${c.slug}`);
    entries.push({
      key: `comparison_page:${c.id}`,
      id: c.id,
      kind: "comparison_page",
      typeLabel: "Comparison page",
      title: c.title,
      keyword: c.competitor,
      intendedDestination: c.destination || expected || site || "Not set",
      platform: c.destination || (site ? new URL(siteUrl(site)!).host : null),
      status,
      statusLabel: STATUS_LABEL[status],
      publishedAt: iso(c.publishedAt),
      liveUrl: c.publishedUrl,
      verified: Boolean(c.verifiedAt),
      verifiedAt: iso(c.verifiedAt),
      verificationNote: c.verificationNote,
      ...index,
      autoPublishAvailable: false,
      publishInstructions: SEO_PUBLISH_INSTRUCTIONS,
    });
  }

  for (const s of input.socialPosts) {
    // Evidence for a published social post: a provider post id plus a
    // published timestamp. A bare "published" status without either is
    // reported as unverified.
    const hasEvidence = Boolean(s.publishedAt) && Boolean(s.externalPostId);
    let status: PublicationStatus;
    if (String(s.status).toLowerCase() === "failed") status = "failed";
    else if (hasEvidence) status = "verified";
    else if (String(s.status).toLowerCase() === "published") status = "unverified";
    else if (String(s.status).toLowerCase() === "scheduled") status = "ready_to_publish";
    else status = "draft";
    entries.push({
      key: `social_post:${s.id}`,
      id: s.id,
      kind: "social_post",
      typeLabel: "Social post",
      title: (s.caption ?? "").slice(0, 120) || "(no caption)",
      keyword: null,
      intendedDestination: s.platform,
      platform: s.platform,
      status,
      statusLabel: STATUS_LABEL[status],
      publishedAt: iso(s.publishedAt),
      liveUrl: s.externalPostId && /^https?:\/\//i.test(s.externalPostId) ? s.externalPostId : null,
      verified: hasEvidence,
      verifiedAt: hasEvidence ? iso(s.publishedAt) : null,
      verificationNote: hasEvidence ? `Provider confirmed post id ${s.externalPostId}.` : null,
      indexStatus: "unknown",
      indexNote: "Search indexing does not apply to social posts.",
      indexCheckedAt: null,
      autoPublishAvailable: true,
      publishInstructions: SOCIAL_PUBLISH_INSTRUCTIONS,
    });
  }

  return entries.sort((a, b) => (b.publishedAt ?? "") .localeCompare(a.publishedAt ?? ""));
}

export interface PublicationRegisterSummary {
  total: number;
  byStatus: Record<PublicationStatus, number>;
  generated: number;
  published: number;
  verified: number;
  autoPublishAvailable: boolean;
  note: string;
}

export function summarizeRegister(entries: PublicationEntry[]): PublicationRegisterSummary {
  const byStatus: Record<PublicationStatus, number> = {
    draft: 0, ready_to_publish: 0, published: 0, verified: 0, failed: 0, unverified: 0,
  };
  for (const e of entries) byStatus[e.status] += 1;
  return {
    total: entries.length,
    byStatus,
    generated: entries.length,
    published: byStatus.published + byStatus.verified,
    verified: byStatus.verified,
    autoPublishAvailable: entries.some((e) => e.autoPublishAvailable),
    note:
      "Generated content is not the same as published content, and published is not the same as verified or indexed. " +
      "A URL must be recorded and successfully checked before an item is shown as verified.",
  };
}

export async function loadPublicationRegister(projectId: number): Promise<{
  entries: PublicationEntry[];
  summary: PublicationRegisterSummary;
}> {
  const [project] = await db
    .select({ websiteUrl: projectsTable.websiteUrl })
    .from(projectsTable)
    .where(eq(projectsTable.id, projectId));

  const blogPosts = await db
    .select()
    .from(seoBlogPostsTable)
    .where(eq(seoBlogPostsTable.projectId, projectId))
    .orderBy(desc(seoBlogPostsTable.createdAt));

  const comparisonPages = await db
    .select()
    .from(seoComparisonPagesTable)
    .where(eq(seoComparisonPagesTable.projectId, projectId))
    .orderBy(desc(seoComparisonPagesTable.createdAt));

  const socialPosts = await db
    .select()
    .from(socialPostsTable)
    .where(eq(socialPostsTable.projectId, projectId))
    .orderBy(desc(socialPostsTable.createdAt))
    .limit(50);

  const entries = buildPublicationRegister({
    websiteUrl: project?.websiteUrl ?? null,
    blogPosts: blogPosts as unknown as RegisterBlogPostRow[],
    comparisonPages: comparisonPages as unknown as RegisterComparisonRow[],
    socialPosts: socialPosts as unknown as RegisterSocialRow[],
  });
  return { entries, summary: summarizeRegister(entries) };
}

// ── Mutations: record a URL, then verify it ──────────────────────────────────

export function normalizeLiveUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const t = raw.trim();
  if (!t) return null;
  // A non-http scheme (ftp:, javascript:, ...) must be rejected, not "fixed" by prepending https://
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : `https://${t}`;
  try {
    const u = new URL(withScheme);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    // Never let a customer-supplied URL point the verifier at internal hosts.
    const host = u.hostname.toLowerCase();
    if (
      host === "localhost" ||
      host === "0.0.0.0" ||
      host.endsWith(".local") ||
      /^127\./.test(host) ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^169\.254\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host)
    ) {
      return null;
    }
    return u.toString();
  } catch {
    return null;
  }
}

function tableFor(kind: string) {
  if (kind === "blog_post") return seoBlogPostsTable;
  if (kind === "comparison_page") return seoComparisonPagesTable;
  return null;
}

export async function recordPublicationUrl(input: {
  projectId: number;
  kind: "blog_post" | "comparison_page";
  id: number;
  url: string;
}): Promise<PublicationEntry | null> {
  const table = tableFor(input.kind);
  if (!table) return null;
  const host = (() => {
    try { return new URL(input.url).host; } catch { return null; }
  })();
  const [updated] = await db
    .update(table)
    .set({
      publicationStatus: "published",
      publishedUrl: input.url,
      publishedAt: new Date(),
      verifiedAt: null,
      verificationNote: "URL recorded by the customer - not verified yet.",
      destination: host,
      updatedAt: new Date(),
    } as never)
    .where(and(eq(table.id, input.id), eq(table.projectId, input.projectId)))
    .returning();
  if (!updated) return null;
  const { entries } = await loadPublicationRegister(input.projectId);
  return entries.find((e) => e.key === `${input.kind}:${input.id}`) ?? null;
}

export async function setPublicationStatus(input: {
  projectId: number;
  kind: "blog_post" | "comparison_page";
  id: number;
  status: "draft" | "ready_to_publish" | "failed";
}): Promise<PublicationEntry | null> {
  const table = tableFor(input.kind);
  if (!table) return null;
  const [updated] = await db
    .update(table)
    .set({
      publicationStatus: input.status,
      ...(input.status === "failed"
        ? { verificationNote: "Marked as failed by the customer." }
        : {}),
      updatedAt: new Date(),
    } as never)
    .where(and(eq(table.id, input.id), eq(table.projectId, input.projectId)))
    .returning();
  if (!updated) return null;
  const { entries } = await loadPublicationRegister(input.projectId);
  return entries.find((e) => e.key === `${input.kind}:${input.id}`) ?? null;
}

/**
 * Fetches the recorded URL and confirms the content is actually there before
 * marking it verified. No URL -> nothing to verify (returns a reason).
 */
export async function verifyPublicationLive(input: {
  projectId: number;
  kind: "blog_post" | "comparison_page";
  id: number;
}): Promise<{ verified: boolean; note: string }> {
  const table = tableFor(input.kind);
  if (!table) return { verified: false, note: "Unsupported content type." };
  const [row] = await db
    .select()
    .from(table)
    .where(and(eq(table.id, input.id), eq(table.projectId, input.projectId)));
  if (!row) return { verified: false, note: "Content not found for this project." };
  const url = (row as { publishedUrl?: string | null }).publishedUrl ?? null;
  if (!url) {
    return { verified: false, note: "No live URL recorded yet - record the URL where this content was published first." };
  }
  const note = await probeUrl(url, (row as { title?: string | null }).title ?? "");
  if (note.ok) {
    await db
      .update(table)
      .set({
        publicationStatus: "verified",
        verifiedAt: new Date(),
        verificationNote: note.note,
        updatedAt: new Date(),
      } as never)
      .where(and(eq(table.id, input.id), eq(table.projectId, input.projectId)));
  } else {
    await db
      .update(table)
      .set({
        publicationStatus: "published",
        verificationNote: note.note,
        updatedAt: new Date(),
      } as never)
      .where(and(eq(table.id, input.id), eq(table.projectId, input.projectId)));
  }
  return { verified: note.ok, note: note.note };
}

/** Extracted so route tests can exercise it without network access. */
export async function probeUrl(
  url: string,
  title: string,
  fetcher: typeof fetch = fetch,
): Promise<{ ok: boolean; note: string }> {
  try {
    const res = await fetcher(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(10_000),
      headers: { "user-agent": "GrowthForgePublicationVerifier/1.0" },
    });
    if (!res.ok) {
      return { ok: false, note: `Live check failed: ${url} answered HTTP ${res.status}.` };
    }
    const body = (await res.text()).slice(0, 200_000);
    const needle = title.trim().toLowerCase().split(/\s+/).slice(0, 6).join(" ");
    const found = needle.length > 8 ? body.toLowerCase().includes(needle) : body.toLowerCase().includes(title.trim().toLowerCase());
    if (!found) {
      return {
        ok: false,
        note: `URL responded HTTP ${res.status}, but the expected content (title) was not found on the page.`,
      };
    }
    return { ok: true, note: `Live check passed: ${url} returned HTTP ${res.status} and contains the published content.` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, note: `Live check failed: ${msg}` };
  }
}