import { randomUUID } from "node:crypto";
import { objectStorageClient, signObjectURL } from "./objectStorage.js";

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
  const apiKey = process.env.FAL_KEY ?? process.env.FAL_AI_API_KEY;
  if (!apiKey) {
    throw new Error("fal.ai image generation is not configured (set FAL_KEY).");
  }

  const model = process.env.FAL_IMAGE_MODEL ?? "fal-ai/flux-pro/v1.1";
  const endpoint = `https://fal.run/${model.split("/").map(encodeURIComponent).join("/")}`;
  const response = await fetch(endpoint, {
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
    signal: AbortSignal.timeout(180_000),
  });

  if (!response.ok) {
    const detail = (await response.text()).slice(0, 500);
    throw new Error(`fal.ai image generation failed (${response.status}): ${detail}`);
  }

  const result = await response.json() as { images?: Array<{ url?: string; content_type?: string }> };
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
