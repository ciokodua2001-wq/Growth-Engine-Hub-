import { createHmac, timingSafeEqual } from "node:crypto";
import { objectStorageClient } from "../objectStorage.js";

/**
 * Signed, provider-fetchable media URLs for Relay v0.2.12.
 * Signature covers asset id, owning project, expiry and extension so a link
 * cannot be replayed for another tenant's asset or after expiry.
 */
const MEDIA_PREFIX = "relay";

export function relayMediaSecret(): string {
  const secret = process.env.TOKEN_ENCRYPTION_KEY || process.env.SESSION_SECRET;
  if (!secret) throw new Error("Media signing secret is not configured");
  return secret;
}

export function signRelayMedia(assetId: string, projectId: number, expiryEpochSec: number, ext: string): string {
  return createHmac("sha256", relayMediaSecret())
    .update(`${assetId}|${projectId}|${expiryEpochSec}|${ext}`)
    .digest("hex");
}

export function verifyRelayMediaSignature(assetId: string, projectId: number, expiryEpochSec: number, ext: string, signature: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(signature)) return false;
  if (!Number.isFinite(expiryEpochSec) || expiryEpochSec * 1000 <= Date.now()) return false;
  const expected = signRelayMedia(assetId, projectId, expiryEpochSec, ext);
  return timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
}

export function relayMediaPath(projectId: number, assetId: string): string {
  return `${MEDIA_PREFIX}/${projectId}/${assetId}`;
}

function bucketId(): string {
  const bucket = process.env.DEFAULT_OBJECT_STORAGE_BUCKET_ID;
  if (!bucket) throw new Error("Object storage is not configured");
  return bucket;
}

export async function saveRelayAssetBytes(projectId: number, assetId: string, bytes: Buffer, mime: string): Promise<void> {
  await objectStorageClient.bucket(bucketId()).file(relayMediaPath(projectId, assetId)).save(bytes, { metadata: { contentType: mime } });
}

export async function readRelayAssetBytes(projectId: number, assetId: string): Promise<Buffer> {
  const [downloaded] = await objectStorageClient.bucket(bucketId()).file(relayMediaPath(projectId, assetId)).download();
  return downloaded;
}

export async function deleteRelayAssetBytes(projectId: number, assetId: string): Promise<void> {
  const file = objectStorageClient.bucket(bucketId()).file(relayMediaPath(projectId, assetId)) as unknown as { delete(opts?: { ignoreNotFound?: boolean }): Promise<void> };
  await file.delete({ ignoreNotFound: true });
}

/** Public media URL for providers, built from the explicit canonical media origin. */
export function relayPublicMediaUrl(assetId: string, projectId: number, ext: string, ttlSeconds = 3600): string {
  const origin = (process.env.RELAY_MEDIA_ORIGIN || process.env.PUBLIC_APP_URL || "").trim().replace(/\/$/, "");
  if (!origin) throw new Error("Public media origin is not configured");
  const expiry = Math.floor(Date.now() / 1000) + ttlSeconds;
  const sig = signRelayMedia(assetId, projectId, expiry, ext);
  return `${origin}/api/relay/media/${encodeURIComponent(assetId)}/${expiry}/${sig}.${ext}`;
}
