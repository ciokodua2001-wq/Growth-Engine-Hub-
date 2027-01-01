import { db } from "@workspace/db";
import { assetsTable } from "@workspace/db";
import { and, desc, eq } from "drizzle-orm";
import { ObjectStorageService, refreshSignedObjectURL, signObjectURL } from "./objectStorage.js";

const service = new ObjectStorageService();

/**
 * Convert a stored logo reference into a fetchable URL for PDF embedding.
 * - http(s)/data URLs pass through unchanged;
 * - `/objects/...` internal object paths are re-signed into a short-lived GET URL.
 * Returns null when the object does not exist or cannot be resolved.
 */
export async function resolveReportLogoUrl(logoUrl: string | null | undefined): Promise<string | null> {
  if (!logoUrl) return null;
  if (/^(https?:\/\/|data:)/i.test(logoUrl)) return logoUrl;
  if (!logoUrl.startsWith("/objects/")) return null;
  try {
    const handle = await service.getObjectEntityFile(logoUrl);
    return await signObjectURL({ ...handle, method: "GET", ttlSec: 3600 });
  } catch {
    return null;
  }
}

/**
 * Resolve the logo a project actually uses.
 *
 * `projects.logo_url` is only set when the owner explicitly pinned a logo there.
 * In the Commercial Video Studio the logo is chosen from the project's uploaded
 * assets instead, so for most real projects that column is empty while a
 * transparent PNG sits in `assets` (type = 'logo'). The branded end card must
 * reuse *that* logo - the one the customer picked - rather than degrade to
 * initials just because the legacy column was never filled.
 */
async function fetchableLogoUrl(stored: string | null | undefined): Promise<string | null> {
  if (!stored) return null;
  // Logo assets are stored as presigned Wasabi URLs with a 24h signature. Old
  // projects therefore hold links that look valid but 403 on fetch, which is
  // exactly how an outro silently degrades to initials. Re-sign before use.
  const fresh = await refreshSignedObjectURL(stored, 7200).catch(() => stored);
  return resolveReportLogoUrl(fresh);
}

export async function resolveProjectLogoUrl(
  projectId: number,
  logoUrl: string | null | undefined,
): Promise<string | null> {
  const direct = await fetchableLogoUrl(logoUrl);
  if (direct) return direct;
  try {
    const rows = await db
      .select({ url: assetsTable.url, mimeType: assetsTable.mimeType })
      .from(assetsTable)
      .where(and(eq(assetsTable.projectId, projectId), eq(assetsTable.type, "logo")))
      .orderBy(desc(assetsTable.createdAt), desc(assetsTable.id))
      .limit(10);
    for (const row of rows) {
      if (!row.url) continue;
      // Transparency-capable formats only - a JPEG "logo" would arrive with a
      // white box pasted onto the art-directed background.
      if (row.mimeType && !/^image\/(png|webp|svg\+xml|x-png)$/i.test(row.mimeType)) continue;
      const signed = await fetchableLogoUrl(row.url);
      if (signed) return signed;
    }
  } catch {
    // No fallback available - the caller degrades to the brand monogram.
  }
  return null;
}
