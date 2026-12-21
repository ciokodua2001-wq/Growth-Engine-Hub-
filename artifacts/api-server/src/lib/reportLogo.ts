import { ObjectStorageService, signObjectURL } from "./objectStorage.js";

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
