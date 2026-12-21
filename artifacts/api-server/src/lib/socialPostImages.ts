import { randomUUID } from "node:crypto";
import { objectStorageClient, signObjectURL } from "./objectStorage.js";
import { getGenerationContext } from "./generationContext.js";

const FAL_QUEUE_BASE = (process.env.FAL_BASE_URL ?? "https://queue.fal.run").replace(/\/$/, "");
const FAL_IMAGE_SIZES: Record<string, string> = {
  instagram: "portrait_4_3",
  tiktok: "portrait_16_9",
  linkedin: "landscape_16_9",
  facebook: "landscape_4_3",
  x: "square_hd",
};

export function getFalImageSize(platform: string): string {
  return FAL_IMAGE_SIZES[platform.toLowerCase()] ?? "square_hd";
}

export function getFalImageModel(): string {
  return process.env.FAL_IMAGE_MODEL ?? "fal-ai/flux-1/schnell";
}

export function getFalImageQueueUrl(model = getFalImageModel()): string {
  return `${FAL_QUEUE_BASE}/${model.split("/").map(encodeURIComponent).join("/")}`;
}

/**
 * Fal routes status/result requests through the model *family* path, not the
 * full model path: submitting to `fal-ai/flux-1/schnell` returns URLs under
 * `fal-ai/flux-1/requests/<id>`. Building `${endpoint}/requests/...` from the
 * submitted model therefore 404s, so the response URLs are always preferred
 * and this only reproduces Fal's documented convention as a fallback.
 */
export function getFalRequestsBaseUrl(model = getFalImageModel()): string {
  const segments = model.split("/").map(encodeURIComponent);
  const familyPath = segments.length > 1 ? segments.slice(0, -1) : segments;
  return `${FAL_QUEUE_BASE}/${familyPath.join("/")}`;
}

export function normalizeFalRequestId(requestId: string): string {
  // Fal has returned model-prefixed IDs in some integrations; status/result
  // routes expect only the request UUID.
  return requestId.includes(":") ? requestId.split(":").pop()! : requestId;
}

/** Add photographic art direction while preserving the generated, caption-specific brief. */
export function buildSocialImagePrompt(imageBrief: string, platform: string): string {
  const aspect = getFalImageSize(platform).replaceAll("_", ":");
  return [
    imageBrief.trim(),
    "Create one premium, beautiful, believable editorial-quality photograph that directly complements the specific social post. Interpret the brief as an art director: make its central idea immediately legible through the subject's action, expression, setting, and visual metaphor. Use natural cinematic light, intentional composition, rich but realistic color, authentic details, and professional commercial photography. Keep a clear focal subject and avoid generic stock-photo staging.",
    `Compose for a ${platform} social feed in ${aspect} aspect ratio. No text, lettering, typography, watermark, logos, UI, charts, collage, or split panels.`,
  ].join("\n\n");
}

export async function generateAndUploadSocialImage(
  imageBrief: string,
  platform: string,
  log: { warn: (obj: object, msg: string) => void },
): Promise<string> {
  const gen = getGenerationContext();
  if (gen?.purpose === "customer" && (gen.plan === "trial" || gen.plan == null || gen.plan === "")) {
    throw new Error("fal.ai image generation is not available on the free trial.");
  }
  const apiKey = process.env.FAL_KEY ?? process.env.FAL_AI_API_KEY;
  if (!apiKey) {
    throw new Error("fal.ai image generation is not configured (set FAL_KEY).");
  }

  const model = getFalImageModel();
  const endpoint = getFalImageQueueUrl(model);
  const submitResponse = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Key ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      prompt: buildSocialImagePrompt(imageBrief, platform),
      image_size: getFalImageSize(platform),
      num_images: 1,
      output_format: "jpeg",
    }),
    signal: AbortSignal.timeout(30_000),
  });

  if (!submitResponse.ok) {
    const detail = (await submitResponse.text()).slice(0, 500);
    throw new Error(`fal.ai image request submission failed (${submitResponse.status}): ${detail}`);
  }

  const submitted = await submitResponse.json() as {
    request_id?: string;
    status_url?: string;
    response_url?: string;
  };
  if (!submitted.request_id) throw new Error("fal.ai image submission did not return a request_id.");

  const requestId = normalizeFalRequestId(submitted.request_id);
  const requestsBase = getFalRequestsBaseUrl(model);
  const statusUrl = submitted.status_url ?? `${requestsBase}/requests/${encodeURIComponent(requestId)}/status`;
  const resultUrl = submitted.response_url ?? `${requestsBase}/requests/${encodeURIComponent(requestId)}`;
  const authHeaders = { Authorization: `Key ${apiKey}` };
  const maxPolls = 90;
  let completed = false;
  for (let attempt = 0; attempt < maxPolls; attempt++) {
    const statusResponse = await fetch(statusUrl, {
      headers: authHeaders,
      signal: AbortSignal.timeout(20_000),
    });
    if (!statusResponse.ok) {
      const detail = (await statusResponse.text()).slice(0, 500);
      throw new Error(`fal.ai image status failed (${statusResponse.status}): ${detail}`);
    }
    const status = await statusResponse.json() as { status?: string; error?: string };
    if (status.status === "COMPLETED") {
      completed = true;
      break;
    }
    if (status.status === "FAILED" || status.status === "CANCELLED") {
      throw new Error(`fal.ai image generation ${status.status.toLowerCase()}: ${status.error ?? "unknown provider error"}`);
    }
    if (status.status !== "IN_QUEUE" && status.status !== "IN_PROGRESS") {
      throw new Error(`fal.ai returned an unknown image-job status: ${status.status ?? "missing status"}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  if (!completed) throw new Error("fal.ai image generation timed out while waiting for the queued job.");

  const resultResponse = await fetch(resultUrl, {
    headers: authHeaders,
    signal: AbortSignal.timeout(30_000),
  });
  if (!resultResponse.ok) {
    const detail = (await resultResponse.text()).slice(0, 500);
    throw new Error(`fal.ai image result fetch failed (${resultResponse.status}): ${detail}`);
  }
  const result = await resultResponse.json() as { images?: Array<{ url?: string; content_type?: string }> };
  const imageUrl = result.images?.[0]?.url;
  if (!imageUrl) {
    throw new Error("fal.ai image response did not include an image URL.");
  }

  const imageResponse = await fetch(imageUrl, { signal: AbortSignal.timeout(60_000) });
  if (!imageResponse.ok) {
    throw new Error(`Failed to download fal.ai raster (${imageResponse.status}).`);
  }
  const contentType = imageResponse.headers.get("content-type") ?? result.images?.[0]?.content_type ?? "image/jpeg";
  if (!contentType.startsWith("image/")) {
    throw new Error(`fal.ai returned a non-image content type: ${contentType}.`);
  }
  const bytes = Buffer.from(await imageResponse.arrayBuffer());
  if (bytes.length === 0 || bytes.length > 25 * 1024 * 1024) {
    throw new Error(`fal.ai returned an invalid image size (${bytes.length} bytes).`);
  }

  const bucketId = process.env.DEFAULT_OBJECT_STORAGE_BUCKET_ID;
  if (!bucketId) throw new Error("Image object storage is not configured (DEFAULT_OBJECT_STORAGE_BUCKET_ID missing).");

  const extension = contentType.includes("png") ? "png" : "jpg";
  const objectName = `images/social-posts/${new Date().toISOString().slice(0, 10)}/${randomUUID()}.${extension}`;
  try {
    await objectStorageClient.bucket(bucketId).file(objectName).save(bytes, {
      metadata: { contentType: extension === "png" ? "image/png" : "image/jpeg" },
    });
  } catch (err) {
    log.warn({ err, platform }, "fal.ai raster generated but object-storage upload failed");
    throw err;
  }

  // Match the existing generated-image flow's 30-day private-object URL policy.
  return signObjectURL({ bucketName: bucketId, objectName, method: "GET", ttlSec: 60 * 60 * 24 * 30 });
}
