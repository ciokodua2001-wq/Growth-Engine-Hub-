import { Router } from "express";
import { createHash } from "node:crypto";
import sharp from "sharp";
import { db, assetsTable } from "@workspace/db";
import { requireUserId, requireProjectOwnershipParam, requireActiveSubscription } from "../lib/authz.js";
import { consumeQuota, getQuotaRemaining, releaseQuota, resolveSubscription } from "../lib/planLimits.js";
import { generateStudioImageAndUpload } from "../lib/socialPostImages.js";
import { TrialBudgetExceededError, TrialSoftRestrictedError } from "../lib/trialBudget.js";
import { getGroundingContext } from "../lib/projectContext.js";
import { generateImageBuffer } from "@workspace/integrations-google-genai/image";
import { objectStorageClient, signObjectURL } from "../lib/objectStorage.js";
import {
  buildStudioPrompt,
  geminiSizeFor,
  normalizeStudioOrientation,
  reservedRegionFor,
  studioCanvasFor,
  wavespeedSizeFor,
  type StudioBusinessContext,
  type StudioOrientation,
} from "../lib/studioImagePrompt.js";
import { languageInfo, resolveEffectiveOutputLanguage } from "../lib/outputLanguage.js";
import { sendCustomerFacingAiError } from "../lib/aiCustomerError.js";
import {
  composeStudioCreative,
  downloadImageBytes,
  extractStudioCommercialText,
  StudioCompositionError,
  type StudioTextSpec,
} from "../lib/studioOverlay.js";

const router = Router();

router.param("id", requireProjectOwnershipParam());

const MAX_TEXT_LEN = { businessName: 120, headline: 160, cta: 80, website: 160 } as const;

function sanitizeOverrides(raw: unknown): {
  businessName?: string;
  headline?: string;
  cta?: string;
  website?: string;
} {
  if (!raw || typeof raw !== "object") return {};
  const src = raw as Record<string, unknown>;
  const out: { businessName?: string; headline?: string; cta?: string; website?: string } = {};
  for (const key of ["businessName", "headline", "cta", "website"] as const) {
    const v = src[key];
    if (typeof v === "string") {
      const trimmed = v.replace(/\s+/g, " ").trim();
      if (trimmed) out[key] = trimmed.slice(0, MAX_TEXT_LEN[key]);
    }
  }
  return out;
}

// ── Generate AI image ─────────────────────────────────────────────────────────
router.post("/projects/:id/images/generate", requireActiveSubscription, async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const projectId = parseInt(req.params.id as string, 10);
  if (isNaN(projectId)) {
    res.status(400).json({ error: "Invalid project ID" });
    return;
  }

  // Validate the requested output language before reserving any image credits.
  let outputLanguage: Awaited<ReturnType<typeof resolveEffectiveOutputLanguage>>;
  try {
    outputLanguage = await resolveEffectiveOutputLanguage(
      (req.body as { locale?: unknown }).locale,
      projectId,
    );
  } catch (err) {
    if (sendCustomerFacingAiError(res, err)) return;
    throw err;
  }

  const {
    prompt,
    style = "photorealistic",
    orientation: orientationRaw = "landscape",
    count = 1,
    overlay: overlayRaw,
  } = req.body as {
    prompt?: string;
    style?: string;
    orientation?: StudioOrientation;
    count?: number;
    overlay?: unknown;
  };
  const orientation: StudioOrientation = normalizeStudioOrientation(orientationRaw);

  const requested = Math.min(Math.max(1, Math.floor(count ?? 1)), 4);
  const sub = await resolveSubscription(projectId);
  const isTrial = sub?.effectivePlan === "trial";

  // Trial: cumulative 2-image allowance. Clamp the batch to what remains; block
  // with the limit message (even at 0) before any provider is contacted.
  let safeCount = requested;
  if (isTrial) {
    const remaining = await getQuotaRemaining(projectId, "image_generation");
    if (remaining <= 0) {
      const denied = await consumeQuota(projectId, "image_generation", 1);
      res.status(403).json({
        error: "Trial limit reached",
        message: denied.allowed
          ? "Trial limit reached: AI image generation is limited to 2 images during your trial. Upgrade your plan to continue."
          : denied.message,
      });
      return;
    }
    safeCount = Math.min(requested, remaining);
  }

  // Reserve up-front so concurrent requests cannot exceed the allowance.
  const quotaResult = await consumeQuota(projectId, "image_generation", safeCount);
  if (!quotaResult.allowed) {
    res.status(403).json({ error: quotaResult.message });
    return;
  }

  // Load business context to ground the prompt and the commercial text layer.
  // If the project's analysis has not completed, still ground with the
  // authoritative project identity (name, website, logo) from req.project.
  const fullCtx = await getGroundingContext(projectId);
  const reqProject = (req as unknown as {
    project?: { name: string; websiteUrl?: string | null; logoUrl?: string | null; description?: string | null };
  }).project;
  const ctx: StudioBusinessContext | null = fullCtx ?? (reqProject ? { project: reqProject } : null);

  // Layer B: extract exact requested commercial text (or authoritative business
  // values for elements the customer asked for without wording). Standalone
  // photography/artwork prompts resolve to needsOverlay=false and stay untouched.
  const textSpec: StudioTextSpec = extractStudioCommercialText(prompt, ctx, sanitizeOverrides(overlayRaw), {
    defaultCta: languageInfo(outputLanguage).defaultCta,
  });
  const reserveForText = textSpec.needsOverlay ? reservedRegionFor(orientation) : null;

  // Layer A: dedicated Studio prompt (no social-post "no text" template),
  // explicit customer instructions first, full business grounding incl. URL.
  const finalPrompt = buildStudioPrompt({
    userPrompt: prompt,
    style,
    orientation,
    ctx,
    reservedRegion: reserveForText,
    outputLanguage,
  });

  const trialCanvas = studioCanvasFor(orientation, "trial");
  const wavespeedSize = wavespeedSizeFor(trialCanvas);
  const geminiSize = geminiSizeFor(orientation);

  const compositionSummary = {
    applied: textSpec.needsOverlay,
    businessName: textSpec.businessName ?? null,
    headline: textSpec.headline ?? null,
    cta: textSpec.cta ?? null,
    website: textSpec.website ?? null,
    logo: Boolean(textSpec.logoRequested && textSpec.logoUrl),
  };

  type StoredImage = { url: string; mimeType: string };
  let stored: StoredImage[] = [];

  if (isTrial) {
    // Trial images use the owner-approved WaveSpeed FLUX Schnell model; each
    // image reserves/reconciles against the trial USD ledger inside the helper.
    const results: StoredImage[] = [];
    let failure: unknown = null;
    for (let i = 0; i < safeCount; i++) {
      try {
        // Deterministic variation key: an identical retry (e.g. after a
        // composition failure) reuses the completed background from the
        // operation cache instead of submitting another paid provider call.
        const briefHash = createHash("sha256")
          .update(`${projectId}\0${orientation}\0${style}\0${String(prompt ?? "").trim()}\0${JSON.stringify(sanitizeOverrides(overlayRaw))}`)
          .digest("hex")
          .slice(0, 20);
        const variationKey = `studio-v1:${briefHash}:i${i}`;
        const backgroundUrl = await generateStudioImageAndUpload(finalPrompt, wavespeedSize, req.log, variationKey);
        if (!textSpec.needsOverlay) {
          results.push({ url: backgroundUrl, mimeType: "image/jpeg" });
          continue;
        }
        const background = await downloadImageBytes(backgroundUrl);
        const composed = await composeStudioCreative({
          background,
          spec: textSpec,
          expected: { width: trialCanvas.width, height: trialCanvas.height },
          ctx,
          prompt,
          style,
          language: outputLanguage,
        });
        const composedUrl = await uploadGeneratedImage(composed.buffer, "image/jpeg", "jpg");
        results.push({ url: composedUrl, mimeType: composed.mimeType });
      } catch (err) {
        failure = err;
        break;
      }
    }
    const unused = safeCount - results.length;
    if (unused > 0) await releaseQuota(projectId, "image_generation", unused);
    if (results.length === 0) {
      req.log.error({ err: failure }, "Trial image generation failed");
      const compositionFailure = failure instanceof StudioCompositionError;
      const softOrBudget = failure instanceof TrialSoftRestrictedError || failure instanceof TrialBudgetExceededError;
      res.status(softOrBudget ? 403 : 502).json({
        error: compositionFailure ? "Commercial text composition failed" : "Image generation failed",
        message: compositionFailure
          ? `${(failure as StudioCompositionError).message} The generated background is retained, so retrying the same brief reuses it without another image credit or provider request.`
          : softOrBudget
            ? (failure as Error).message
            : "Image generation is temporarily unavailable. Please try again later or contact support if this persists.",
      });
      return;
    }
    stored = results;
  } else {
    // Paid plans: existing Gemini image path. Backgrounds are cached per brief
    // in object storage so a deterministic-composition retry never re-bills Gemini.
    const hasOverlay = textSpec.needsOverlay;
    const paidDims = paidCanvasFor(orientation);
    const overlayKey = JSON.stringify(sanitizeOverrides(overlayRaw));
    const storedPaid: StoredImage[] = [];
    let compositionFailure: StudioCompositionError | null = null;
    let providerFailure: unknown = null;
    try {
      for (let i = 0; i < safeCount; i++) {
        const cacheKey = createHash("sha256")
          .update(`studio-paid-v1\0${projectId}\0${orientation}\0${style}\0${String(prompt ?? "").trim()}\0${overlayKey}\0${JSON.stringify(textSpec.requiredTexts)}\0i${i}`)
          .digest("hex");
        const objectName = `images/studio-bg-cache/${cacheKey}.png`;
        let background = await readCachedBackground(objectName);
        if (!background) {
          background = await generateImageBuffer(finalPrompt, geminiSize);
          await writeCachedBackground(objectName, background, await detectImageContentType(background));
        }
        if (!hasOverlay) {
          storedPaid.push({ url: await uploadGeneratedImage(background, "image/png", "png"), mimeType: "image/png" });
          continue;
        }
        const composed = await composeStudioCreative({
          background,
          spec: textSpec,
          expected: paidDims,
          // Gemini returns its own approximate canvas (e.g. 1376x768 for a
          // 1536x1024 request), so fit-crop onto the paid canvas before planning.
          normalizeBackground: true,
          ctx,
          prompt,
          style,
          language: outputLanguage,
        });
        storedPaid.push({ url: await uploadGeneratedImage(composed.buffer, "image/jpeg", "jpg"), mimeType: composed.mimeType });
      }
      stored = storedPaid;
    } catch (err: unknown) {
      await releaseQuota(projectId, "image_generation", safeCount);
      if (err instanceof StudioCompositionError) compositionFailure = err; else providerFailure = err;
    }
    if (compositionFailure) {
      req.log.warn({ err: compositionFailure, projectId }, "Commercial text composition failed");
      res.status(502).json({
        error: "Commercial text composition failed",
        message: `${compositionFailure.message} The generated background is retained, so retrying the same brief reuses it without another provider request. No charge was applied.`,
      });
      return;
    }
    if (providerFailure) {
      req.log.error({ err: providerFailure }, "Image generation failed");
      const rawMessage = providerFailure instanceof Error ? providerFailure.message : String(providerFailure);
      const clientMessage = /safety filter/i.test(rawMessage)
        ? "Your prompt may have been blocked by our content safety filters. Try rephrasing it and generating again."
        : "Image generation is temporarily unavailable. Please try again later or contact support if this persists.";
      res.status(502).json({ error: "Image generation failed", message: clientMessage });
      return;
    }
  }

  const urls = stored.map((s) => s.url);

  // Register each generated image in the Asset Library. Non-fatal: the images
  // are already generated and the user should still receive them even if the
  // library registration fails (we log and continue).
  try {
    // A blank brief has no customer wording to name the asset by: use the
    // derived commercial copy so automatic branded creatives stay findable in
    // the Asset Library instead of piling up as "AI-generated image".
    const derivedName = textSpec.needsOverlay
      ? (textSpec.headline || textSpec.businessName || textSpec.cta || "").trim()
      : "";
    const imageName = prompt?.trim()
      ? prompt.trim().slice(0, 80)
      : derivedName
        ? derivedName.slice(0, 80)
        : "AI-generated image";
    await db.insert(assetsTable).values(
      stored.map((s) => ({
        projectId,
        type: "image",
        name: imageName,
        url: s.url,
        thumbnailUrl: s.url,
        mimeType: s.mimeType,
      }))
    );
  } catch (err: unknown) {
    req.log.error({ err }, "Image asset registration failed");
  }

  res.json({
    urls,
    prompt: finalPrompt,
    style,
    orientation,
    count: urls.length,
    composition: compositionSummary,
  });
});

// ── Helpers ───────────────────────────────────────────────────────────────────

function paidCanvasFor(orientation: StudioOrientation): { width: number; height: number } {
  const c = studioCanvasFor(orientation, "paid");
  return { width: c.width, height: c.height };
}


async function detectImageContentType(buffer: Buffer): Promise<string> {
  try {
    const meta = await sharp(buffer).metadata();
    if (meta.format === "png") return "image/png";
    if (meta.format === "webp") return "image/webp";
    return "image/jpeg";
  } catch {
    return "image/png";
  }
}

async function readCachedBackground(objectName: string): Promise<Buffer | null> {
  const bucketId = process.env.DEFAULT_OBJECT_STORAGE_BUCKET_ID;
  if (!bucketId) return null;
  try {
    const [buf] = await objectStorageClient.bucket(bucketId).file(objectName).download();
    return Buffer.isBuffer(buf) && buf.length > 0 ? buf : null;
  } catch {
    return null;
  }
}

async function writeCachedBackground(objectName: string, buffer: Buffer, contentType: string): Promise<void> {
  const bucketId = process.env.DEFAULT_OBJECT_STORAGE_BUCKET_ID;
  if (!bucketId) return;
  try {
    await objectStorageClient.bucket(bucketId).file(objectName).save(buffer, { metadata: { contentType } });
  } catch {
    // Cache write failure is non-fatal: generation still completes.
  }
}

async function uploadGeneratedImage(buffer: Buffer, contentType: string, ext: string): Promise<string> {
  const bucketId = process.env.DEFAULT_OBJECT_STORAGE_BUCKET_ID;
  if (!bucketId) {
    throw new Error("Object storage not configured (DEFAULT_OBJECT_STORAGE_BUCKET_ID not set)");
  }

  const objectName = `images/generated-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
  const bucket = objectStorageClient.bucket(bucketId);
  await bucket.file(objectName).save(buffer, { metadata: { contentType } });

  // 30-day signed URL - long-lived enough for marketing use
  return signObjectURL({ bucketName: bucketId, objectName, method: "GET", ttlSec: 60 * 60 * 24 * 30 });
}

export default router;
