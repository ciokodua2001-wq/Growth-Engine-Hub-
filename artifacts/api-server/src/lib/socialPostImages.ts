import { createHash, randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { db, platformCreditBanksTable, platformCreditTransactionsTable, socialImageOperationsTable } from "@workspace/db";
import { objectStorageClient, signObjectURL } from "./objectStorage.js";
import { getGenerationContext } from "./generationContext.js";
import { buildTrialOperationKey } from "./operationKey.js";
import { getWavespeedApiKey, getWavespeedImageBaseUrl, getWavespeedImageModel, getWavespeedSocialImageCostUsd } from "./textProviderConfig.js";
import { lookupTrialOperation, reserveTrialTextSpend, reconcileTrialTextSpend, TrialDuplicateOperationError, TrialConflictingOperationError } from "./trialBudget.js";

const IMAGE_SIZES: Record<string, string> = {
  instagram: "4:3",
  tiktok: "9:16",
  linkedin: "16:9",
  facebook: "4:3",
  x: "1:1",
};

/** WaveSpeed social-image dimensions; retained as a compatibility name for existing crop helpers. */
export function getFalImageSize(platform: string): string {
  return IMAGE_SIZES[platform.toLowerCase()] ?? "1:1";
}
export function getFalImageModel(): string {
  return getWavespeedImageModel();
}
export function getFalImageQueueUrl(model = getFalImageModel()): string {
  return `${getWavespeedImageBaseUrl()}/${model.split("/").map(encodeURIComponent).join("/")}`;
}
export function getFalRequestsBaseUrl(model = getFalImageModel()): string {
  return `${getWavespeedImageBaseUrl()}/${model.split("/").map(encodeURIComponent).join("/")}`;
}
export function normalizeFalRequestId(requestId: string): string {
  return requestId.includes(":") ? requestId.split(":").pop()! : requestId;
}

export function buildSocialImagePrompt(imageBrief: string, platform: string): string {
  const aspect = getFalImageSize(platform);
  return [
    imageBrief.trim(),
    "Create one premium, beautiful, believable editorial-quality photograph that directly complements the specific social post. Interpret the brief as an art director: make its central idea immediately legible through the subject's action, expression, setting, and visual metaphor. Use natural cinematic light, intentional composition, rich but realistic color, authentic details, and professional commercial photography. Keep a clear focal subject and avoid generic stock-photo staging.",
    `Compose for a ${platform} social feed in ${aspect} aspect ratio. No text, lettering, typography, watermark, logos, UI, charts, collage, or split panels.`,
  ].join("\n\n");
}

async function pollWaveSpeed(taskId: string, key: string): Promise<string> {
  const base = getWavespeedImageBaseUrl();
  for (let i = 0; i < 90; i++) {
    const response = await fetch(`${base}/predictions/${encodeURIComponent(taskId)}/result`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(30_000),
    });
    const body = await response.text();
    if (!response.ok) throw new Error(`WaveSpeed image poll HTTP ${response.status}: ${body.slice(0, 500)}`);
    const parsed = JSON.parse(body) as { data?: { status?: string; outputs?: unknown; error?: unknown }; status?: string; outputs?: unknown; error?: unknown };
    const result = parsed.data ?? parsed;
    const status = (result.status ?? "").toLowerCase();
    if (status === "completed") {
      const outputs = result.outputs;
      const first = Array.isArray(outputs) ? outputs[0] : undefined;
      const url = typeof first === "string" ? first : first && typeof first === "object" ? (first as Record<string, unknown>).url ?? (first as Record<string, unknown>).image : undefined;
      if (typeof url !== "string" || !url) throw new Error("WaveSpeed completed without an image URL.");
      return url;
    }
    if (["failed", "cancelled", "timeout", "deleted"].includes(status)) {
      throw new Error(`WaveSpeed image task ${taskId} ${status}: ${JSON.stringify(result.error ?? "provider failure")}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  throw new Error(`WaveSpeed image task ${taskId} timed out; automatic resubmission is disabled.`);
}

async function submitWaveSpeedPrompt(finalPrompt: string, size: string, key: string): Promise<Buffer> {
  const endpoint = getFalImageQueueUrl();
  const submit = await fetch(endpoint, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: finalPrompt, size, num_images: 1, output_format: "jpeg" }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await submit.text();
  if (!submit.ok) throw new Error(`WaveSpeed image submission HTTP ${submit.status}: ${text.slice(0, 500)}`);
  const json = JSON.parse(text) as { data?: { id?: string }; id?: string };
  const taskId = json.data?.id ?? json.id;
  if (!taskId) throw new Error("WaveSpeed image submission returned no prediction id; operation is not retried.");
  const imageUrl = await pollWaveSpeed(taskId, key);
  const response = await fetch(imageUrl, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`WaveSpeed image download HTTP ${response.status}`);
  const contentType = response.headers.get("content-type") ?? "image/jpeg";
  if (!contentType.startsWith("image/")) throw new Error(`WaveSpeed returned non-image content type ${contentType}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.length || bytes.length > 25 * 1024 * 1024) throw new Error(`WaveSpeed returned invalid image size (${bytes.length})`);
  return bytes;
}

async function storeImage(bytes: Buffer, platform: string): Promise<string> {
  const bucketId = process.env.DEFAULT_OBJECT_STORAGE_BUCKET_ID;
  if (!bucketId) throw new Error("Image object storage is not configured (DEFAULT_OBJECT_STORAGE_BUCKET_ID missing).");
  const objectName = `images/social-posts/${new Date().toISOString().slice(0, 10)}/${randomUUID()}.jpg`;
  await objectStorageClient.bucket(bucketId).file(objectName).save(bytes, { metadata: { contentType: "image/jpeg" } });
  return signObjectURL({ bucketName: bucketId, objectName, method: "GET", ttlSec: 2_592_000 });
}

/** Finalize the image and its WaveSpeed USD bank debit atomically and once. */
async function finalizeImageAndRecordCredit(input: {
  operationKey: string; url: string; amountUsd: number; projectId: number | null; userId: string;
}): Promise<void> {
  await db.transaction(async (tx) => {
    const [operation] = await tx.select().from(socialImageOperationsTable)
      .where(and(eq(socialImageOperationsTable.operationKey, input.operationKey), isNull(socialImageOperationsTable.creditRecordedAt)))
      .for("update");
    if (!operation) {
      const [existing] = await tx.select().from(socialImageOperationsTable)
        .where(eq(socialImageOperationsTable.operationKey, input.operationKey));
      if (existing?.status === "completed" && existing.resultUrl === input.url) return;
      throw new Error("Social image credit is already recorded or operation cannot be finalized.");
    }

    await tx.insert(platformCreditBanksTable).values({
      provider: "wavespeed", displayName: "WaveSpeed AI", unit: "USD", balance: 0, peakBalance: 0, totalAdded: 0,
    }).onConflictDoNothing({ target: platformCreditBanksTable.provider });
    const [bank] = await tx.select().from(platformCreditBanksTable)
      .where(eq(platformCreditBanksTable.provider, "wavespeed")).for("update");
    if (!bank) throw new Error("WaveSpeed credit bank could not be initialized.");
    const balanceAfter = Math.max(0, bank.balance - input.amountUsd);
    await tx.update(platformCreditBanksTable).set({
        balance: balanceAfter,
        totalUsdSpent: (bank.totalUsdSpent ?? 0) + input.amountUsd,
        totalCreditsConsumed: (bank.totalCreditsConsumed ?? 0) + input.amountUsd,
        updatedAt: new Date(),
    }).where(eq(platformCreditBanksTable.provider, "wavespeed"));
    await tx.insert(platformCreditTransactionsTable).values({
      provider: "wavespeed", type: "deduction", amount: input.amountUsd, balanceAfter,
      description: `Social image generation (${getWavespeedImageModel()})`,
      referenceId: `social-image:${input.operationKey}`, projectId: input.projectId, userId: input.userId,
    });
    await tx.update(socialImageOperationsTable).set({
      status: "completed", resultUrl: input.url, creditRecordedAt: new Date(), updatedAt: new Date(),
    }).where(eq(socialImageOperationsTable.operationKey, input.operationKey));
  });
}

/**
 * Social post raster generation is WaveSpeed-only (owner-approved FLUX Schnell model), shared-key,
 * independently configured from the WaveSpeed LLM endpoint. Trial requests use
 * the same cumulative $0.09/$0.11/$0.14 ledger as trial text and persist results
 * for idempotent replay. Provider submission uncertainty is never auto-retried.
 */
async function runWavespeedImageOperation(input: {
  operationKind: string;
  contentHash: string;
  prompt: string;
  size: string;
  platformLabel: string;
  log: { warn: (obj: object, msg: string) => void };
}): Promise<string> {
  const { operationKind, contentHash, prompt, size, platformLabel, log } = input;
  const ctx = getGenerationContext();
  if (!ctx?.userId) throw new Error("Image generation requires an authenticated account context.");
  if (ctx.purpose !== "customer") throw new Error("Social image generation must be explicitly initiated by an authenticated customer request.");
  if (ctx.plan == null || ctx.plan === "") throw new Error("Account entitlement could not be resolved for image generation.");

  const key = getWavespeedApiKey();
  if (!key) throw new Error("WaveSpeed image generation is unavailable (WAVESPEED_API_KEY missing); no fallback provider is permitted.");
  const price = getWavespeedSocialImageCostUsd();
  const projectId = ctx.projectId ?? null;
  const operationKey = buildTrialOperationKey({ userId: ctx.userId, projectId, kind: operationKind, contentHash });
  const [existing] = await db.select().from(socialImageOperationsTable).where(eq(socialImageOperationsTable.operationKey, operationKey));
  if (existing) {
    if (existing.contentHash !== contentHash) throw new Error("This image operation identifier conflicts with different content.");
    if (existing.status === "completed" && existing.resultUrl) return existing.resultUrl;
    throw new Error("This image operation is already reserved or uncertain; provider submission will not be repeated.");
  }

  try {
    await db.insert(socialImageOperationsTable).values({ operationKey, userId: ctx.userId, projectId, contentHash, status: "reserved" });
  } catch {
    const [raced] = await db.select().from(socialImageOperationsTable).where(eq(socialImageOperationsTable.operationKey, operationKey));
    if (raced?.contentHash !== contentHash) throw new Error("This image operation identifier conflicts with different content.");
    if (raced?.status === "completed" && raced.resultUrl) return raced.resultUrl;
    throw new Error("This image operation is already reserved or uncertain; provider submission will not be repeated.");
  }

  let trialReserved = false;
  let providerStarted = false;
  try {
    if (ctx.plan === "trial") {
      const reservation = await reserveTrialTextSpend(ctx.userId, price, operationKey, { contentHash, projectId });
      if (reservation.duplicate) {
        const prior = await lookupTrialOperation(operationKey);
        const savedUrl = prior?.resultJson && typeof prior.resultJson === "object" ? (prior.resultJson as { url?: string }).url : undefined;
        if (reservation.status === "reconciled" && savedUrl) return savedUrl;
        throw new TrialDuplicateOperationError(operationKey, reservation.status);
      }
      trialReserved = true;
    }
    providerStarted = true;
    const bytes = await submitWaveSpeedPrompt(prompt, size, key);
    const url = await storeImage(bytes, platformLabel);
    await finalizeImageAndRecordCredit({ operationKey, url, amountUsd: price, projectId, userId: ctx.userId });
    if (trialReserved) await reconcileTrialTextSpend(ctx.userId, operationKey, price, price, { url, provider: "wavespeed", model: getWavespeedImageModel() });
    return url;
  } catch (err) {
    // The provider may have accepted a request before the connection failed.
    // Charge the reserved trial amount conservatively and keep the op blocked.
    if (trialReserved && providerStarted) await reconcileTrialTextSpend(ctx.userId, operationKey, price, price).catch((reconcileErr) => log.warn({ err: reconcileErr, platform: platformLabel }, "Failed to reconcile uncertain WaveSpeed image charge"));
    if (!providerStarted) {
      if (trialReserved) await reconcileTrialTextSpend(ctx.userId, operationKey, price, 0).catch(() => undefined);
      await db.delete(socialImageOperationsTable).where(eq(socialImageOperationsTable.operationKey, operationKey)).catch(() => undefined);
    } else {
      await db.update(socialImageOperationsTable).set({ status: "uncertain", updatedAt: new Date() }).where(eq(socialImageOperationsTable.operationKey, operationKey)).catch(() => undefined);
    }
    throw err;
  }
}

/** Social-post editorial image (unchanged behaviour: social prompt template, 1024x1024). */
export async function generateAndUploadSocialImage(
  imageBrief: string,
  platform: string,
  log: { warn: (obj: object, msg: string) => void },
  variationKey?: string,
): Promise<string> {
  const contentHash = createHash("sha256")
    .update(`${platform.toLowerCase()}\0${imageBrief.trim()}${variationKey ? `\0${variationKey}` : ""}`)
    .digest("hex");
  return runWavespeedImageOperation({
    operationKind: "social-image",
    contentHash,
    prompt: buildSocialImagePrompt(imageBrief, platform),
    size: "1024*1024",
    platformLabel: platform,
    log,
  });
}

/**
 * Creative Image Studio background (Trial / WaveSpeed FLUX Schnell). Uses the
 * Studio-authored final prompt and canvas size verbatim (no social template),
 * and the same trial ledger / idempotent operation cache so an identical retry
 * (same finalPrompt + size + variationKey) reuses the stored background
 * instead of submitting another paid provider request.
 */
export async function generateStudioImageAndUpload(
  finalPrompt: string,
  size: string,
  log: { warn: (obj: object, msg: string) => void },
  variationKey: string,
): Promise<string> {
  const contentHash = createHash("sha256")
    .update(`studio\0${size}\0${finalPrompt.trim()}\0${variationKey}`)
    .digest("hex");
  return runWavespeedImageOperation({
    operationKind: "studio-image",
    contentHash,
    prompt: finalPrompt,
    size,
    platformLabel: "studio",
    log,
  });
}
