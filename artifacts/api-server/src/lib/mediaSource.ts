/**
 * Shared helpers for turning a stored media reference into a fetchable URL and
 * for reading stored objects (logo assets, exports) reliably.
 *
 * These lived inside routes/assemble.ts until the post-processing pipeline
 * needed them too; keeping one implementation means the download proxy, the
 * end-card pass and the enhancement pipeline all resolve storage the same way.
 */
import { signObjectURL } from "./objectStorage.js";

/** Re-sign a stored GCS/Wasabi signed URL with a fresh 24-hour TTL. */
export async function refreshAssemblyUrl(storedUrl: string): Promise<string> {
  if (!storedUrl || !storedUrl.startsWith("http")) return storedUrl;
  try {
    const u = new URL(storedUrl);
    const parts = u.pathname.split("/").filter(Boolean);
    if (parts.length < 2) return storedUrl;
    const bucketName = parts[0]!;
    const objectName = parts.slice(1).map(decodeURIComponent).join("/");
    return await signObjectURL({ bucketName, objectName, method: "GET", ttlSec: 86_400 });
  } catch {
    return storedUrl;
  }
}

/**
 * Sign an internal `grok-object://` reference for a specific video.
 *
 * End-card exports (and newer provider renders) are stored as bucket refs
 * rather than presigned https URLs, so anything that consumes them - the
 * download proxy, the end-card pass, the studio player - needs a signed GET.
 * Only the namespaces belonging to that video are allowed.
 */
export async function signGrokObjectRef(videoId: number, storedUrl: string): Promise<string | null> {
  if (!storedUrl.startsWith("grok-object://")) return null;
  const ref = storedUrl.slice("grok-object://".length);
  const slash = ref.indexOf("/");
  if (slash <= 0) return null;
  const bucketName = decodeURIComponent(ref.slice(0, slash));
  const objectName = ref.slice(slash + 1).split("/").map(decodeURIComponent).join("/");
  const allowedPrefixes = [`commercial/grok/${videoId}/`, `commercial/minimax/${videoId}/`];
  if (bucketName !== process.env.DEFAULT_OBJECT_STORAGE_BUCKET_ID) return null;
  if (!allowedPrefixes.some((prefix) => objectName.startsWith(prefix))) return null;
  try {
    return await signObjectURL({ bucketName, objectName, method: "GET", ttlSec: 600 });
  } catch {
    return null;
  }
}

/** Resolve any stored media reference (bucket ref or signed URL) to a fetchable URL. */
export async function resolveCompletedVideoUrl(projectId: number, videoId: number, storedUrl: string): Promise<string> {
  if (storedUrl.startsWith("grok-object://")) {
    const signed = await signGrokObjectRef(videoId, storedUrl);
    if (!signed) throw new Error("Stored video reference is invalid");
    return signed;
  }
  if (storedUrl.startsWith("/api/projects/")) throw new Error("Unsupported video media URL");
  return refreshAssemblyUrl(storedUrl);
}

/** Fetch a stored object, re-signing on a 403/404 before giving up. */
export async function fetchStoredObject(storedUrl: string, label: string): Promise<Buffer> {
  const attempt = async (): Promise<Response> =>
    fetch(await refreshAssemblyUrl(storedUrl), { signal: AbortSignal.timeout(20_000) });
  let first: Response;
  try { first = await attempt(); }
  catch (e) { throw new Error(`${label} fetch failed: ${e instanceof Error ? e.message : String(e)}`); }
  if (first.ok) return Buffer.from(await first.arrayBuffer());
  if (first.status === 403 || first.status === 404) {
    // Re-sign from scratch and retry once - a stale signature is indistinguishable
    // from a genuinely missing key until you ask again with fresh credentials.
    const second = await attempt();
    if (second.ok) return Buffer.from(await second.arrayBuffer());
    throw new Error(`${label} unavailable (${second.status})`);
  }
  throw new Error(`${label} unavailable (${first.status})`);
}

export function hasPngTransparency(png: Buffer): boolean {
  if (png[25] === 4 || png[25] === 6) return true;
  if (png[25] !== 3) return false;
  for (let offset = 8; offset + 12 <= png.length;) {
    const length = png.readUInt32BE(offset);
    if (length > png.length - offset - 12) return false;
    const type = png.toString("ascii", offset + 4, offset + 8);
    if (type === "tRNS") return true;
    if (type === "IEND") return false;
    offset += 12 + length;
  }
  return false;
}
