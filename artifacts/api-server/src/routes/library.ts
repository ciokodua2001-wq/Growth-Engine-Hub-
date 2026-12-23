import { Router } from "express";
import { ne, and, eq, desc } from "drizzle-orm";
import { db } from "@workspace/db";
import {
  videosTable,
  contentTable,
  socialPostsTable,
  emailCampaignsTable,
  adCreativesTable,
  assetsTable,
} from "@workspace/db";
import { requireProjectOwnershipParam } from "../lib/authz.js";
import { refreshSignedObjectURL } from "../lib/objectStorage.js";

// Unified Asset Library. Aggregates every authoritative asset record for a
// project into one normalized list WITHOUT duplicating files: each item points
// back to its source table + source module for preview, download and deep-link.

const router = Router();

router.param("id", requireProjectOwnershipParam());

function humanize(s: string | null | undefined): string {
  if (!s) return "Other";
  return s
    .replace(/[_-]+/g, " ")
    .split(" ")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

function platformLabel(p: string): string {
  const map: Record<string, string> = {
    google_ads: "Google Ads",
    meta: "Meta Ads",
    linkedin: "LinkedIn",
    instagram: "Instagram",
    tiktok: "TikTok",
    x: "X",
    twitter: "X",
    facebook: "Facebook",
  };
  return map[p] ?? humanize(p);
}

function uploadCategory(type: string, mimeType: string | null): string {
  const t = (type ?? "").toLowerCase();
  const m = (mimeType ?? "").toLowerCase();
  if (t.includes("video") || m.startsWith("video/")) return "video";
  if (t.includes("image") || t.includes("logo") || t.includes("brand") || m.startsWith("image/")) return "image";
  if (t.includes("document") || t.includes("script") || t.includes("pdf") || t.includes("text")) return "document";
  return "document";
}

function excerpt(text: string | null | undefined, max = 280): string | null {
  if (!text) return null;
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? clean.slice(0, max) + "..." : clean;
}

router.get("/projects/:id/library", async (req, res): Promise<void> => {
  const projectId = parseInt(req.params.id as string, 10);
  if (Number.isNaN(projectId)) {
    res.status(400).json({ error: "Invalid project id" });
    return;
  }

  try {
    const [videos, content, social, emails, ads, uploads] = await Promise.all([
      db.select().from(videosTable).where(eq(videosTable.projectId, projectId)).orderBy(desc(videosTable.createdAt)),
      db.select().from(contentTable).where(eq(contentTable.projectId, projectId)).orderBy(desc(contentTable.createdAt)),
      db.select().from(socialPostsTable).where(eq(socialPostsTable.projectId, projectId)).orderBy(desc(socialPostsTable.createdAt)),
      db.select().from(emailCampaignsTable).where(eq(emailCampaignsTable.projectId, projectId)).orderBy(desc(emailCampaignsTable.createdAt)),
      db.select().from(adCreativesTable).where(and(eq(adCreativesTable.projectId, projectId), ne(adCreativesTable.status, "quarantined_placeholder"))).orderBy(desc(adCreativesTable.createdAt)),
      db.select().from(assetsTable).where(eq(assetsTable.projectId, projectId)).orderBy(desc(assetsTable.createdAt)),
    ]);

    const items = [
      ...videos.map((v) => ({
        id: v.id,
        category: "video" as const,
        label: "Commercial Video",
        title: v.title,
        previewUrl: v.thumbnailUrl ?? null,
        downloadUrl: v.videoUrl ?? null,
        excerpt: null,
        sourceModule: "videos",
        status: v.status,
        createdAt: v.createdAt.toISOString(),
      })),
      ...content.map((c) => ({
        id: c.id,
        category: "document" as const,
        label: humanize(c.type),
        title: c.title,
        previewUrl: null,
        downloadUrl: null,
        excerpt: excerpt(c.body),
        sourceModule: "content",
        status: c.status,
        createdAt: c.createdAt.toISOString(),
      })),
      ...social.map((s) => ({
        id: s.id,
        category: "social" as const,
        label: platformLabel(s.platform),
        title: excerpt(s.caption, 120) ?? s.platform,
        previewUrl: s.imageUrl ?? null,
        downloadUrl: s.imageUrl ?? null,
        excerpt: excerpt(s.caption),
        sourceModule: "social",
        status: s.status,
        createdAt: s.createdAt.toISOString(),
      })),
      ...emails.map((e) => ({
        id: e.id,
        category: "email" as const,
        label: humanize(e.type),
        title: e.subject,
        previewUrl: null,
        downloadUrl: null,
        excerpt: excerpt(e.body),
        sourceModule: "email",
        status: e.status,
        createdAt: e.createdAt.toISOString(),
      })),
      ...ads.map((a) => ({
        id: a.id,
        category: "ad" as const,
        label: platformLabel(a.platform),
        title: a.headline,
        previewUrl: a.imageUrl ?? null,
        downloadUrl: a.imageUrl ?? null,
        excerpt: excerpt(a.description),
        sourceModule: "ads",
        status: a.status,
        createdAt: a.createdAt.toISOString(),
      })),
      ...uploads.map((u) => ({
        id: u.id,
        category: uploadCategory(u.type, u.mimeType) as "video" | "image" | "document",
        label: humanize(u.type),
        title: u.name,
        previewUrl: u.url ?? u.thumbnailUrl ?? null,
        downloadUrl: u.url ?? null,
        excerpt: null,
        sourceModule: "assets",
        status: null,
        createdAt: u.createdAt.toISOString(),
      })),
    ];

    items.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    // Refresh any expired presigned URLs so historical assets remain reachable.
    // refreshSignedObjectURL re-signs locally (no network I/O) and passes
    // public/plain URLs through unchanged.
    const refreshed = await Promise.all(
      items.map(async (it) => ({
        ...it,
        previewUrl: it.previewUrl ? await refreshSignedObjectURL(it.previewUrl) : null,
        downloadUrl: it.downloadUrl ? await refreshSignedObjectURL(it.downloadUrl) : null,
      }))
    );

    res.json({ items: refreshed, total: refreshed.length });
  } catch (err) {
    req.log.error({ err }, "GET /projects/:id/library failed");
    res.status(500).json({ error: "Failed to load library" });
  }
});

export default router;
