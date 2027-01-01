/**
 * Assembly routes - POST to start, GET to poll status.
 *
 * POST /projects/:id/videos/:videoId/assemble
 *   Accepts: { outputFormats, transitionType, transitionDuration, logoUrl,
 *              logoPosition, logoOpacity, backgroundMusicUrl, captionsEnabled,
 *              captionPreset, captionX, captionY, captionScale }
 *   Returns: { assemblyIds, assemblies[] }
 *
 *   Deduplication: if a "complete" assembly already exists for a requested format
 *   with the same options fingerprint, it is returned immediately without re-running
 *   FFmpeg - preventing redundant CPU/storage spend when users click assemble twice.
 *   This check runs even for force=true retries (button or client auto-retry), so a
 *   retry that races a genuinely slow-but-successful encode resolves instantly
 *   instead of burying the real result behind a second full re-encode.
 *
 * GET /projects/:id/videos/:videoId/assemblies
 *   Returns: { assemblies[], overallStatus, progress }
 *
 * GET /projects/:id/videos/:videoId/assemblies/:assemblyId
 *   Returns: { assembly }
 */

import { createHash, randomUUID } from "crypto";

// Bump whenever the caption layout/ASS renderer changes so cached captioned
// assemblies are invalidated and re-rendered with the new rules.
const CAPTION_RENDERER_VERSION = "v3-safe-area-wrap";
import { Readable } from "stream";
import { Router } from "express";
import multer from "multer";
import { db } from "@workspace/db";
import {
  videosTable,
  klingSceneJobsTable,
  commercialAssembliesTable,
  assetsTable,
} from "@workspace/db";
import { eq, and, inArray, notInArray } from "drizzle-orm";
import { requireUserId, requireProjectOwnershipParam } from "../lib/authz.js";
import { objectStorageClient, signObjectURL } from "../lib/objectStorage.js";
import {
  getAssembler,
  checkAssemblerRequirements,
  type OutputFormat,
  type AssemblyOptions,
  type CaptionPreset,
} from "../lib/ffmpegAssembler.js";
import { compositeLogoOnVideo, compositeCaptionsOnVideo } from "../lib/ffmpegAssembler.js";
import { resolveLogoFreeSource } from "../lib/logoSource.js";
import {
  normalizeEndCardOptions,
  resolveEndCardRender,
  renderEndCardFrame,
  END_CARD_FADE_SEC,
  END_CARD_DEFAULT_DURATION,
  END_CARD_STYLES,
  type NormalizedEndCardOptions,
} from "../lib/endCard.js";
import { renderEndCardClip } from "../lib/endCardVideo.js";
import {
  appendEndCardToVideoDetailed,
  endCardSeed,
  persistPreEndCardUrl,
  resolveEndCardFreeSource,
} from "../lib/endCardVideo.js";
import { projectsTable } from "@workspace/db";
import { resolveProjectLogoUrl } from "../lib/reportLogo.js";
import { applyEnhancementPatch, composeCombination, getEnhancementState, getEnhancementVariants, normalizeInclude, PlacementRequiredError, type PipelinePatch, type PipelineStepName } from "../lib/postPipeline.js";
import {
  refreshAssemblyUrl,
  signGrokObjectRef,
  resolveCompletedVideoUrl,
  fetchStoredObject,
  hasPngTransparency,
} from "../lib/mediaSource.js";
import pino from "pino";

const router = Router();
const logger = pino({ name: "assemble.route" });

// Re-sign a GCS signed URL with a fresh 24-hour TTL.
// Both scene videos (4-hour TTL) and assembled videos (24-hour TTL) can expire.
const VALID_FORMATS: OutputFormat[] = ["landscape", "square", "vertical"];
const VALID_TRANSITIONS = ["fade", "dissolve", "wipeleft", "wiperight", "slideup", "slidedown"];
const VALID_POSITIONS = ["br", "bl", "tr", "tl"];

// This post-render operation uses FFmpeg on the completed assembly; it never invokes AI.
router.post("/projects/:id/videos/:videoId/assemblies/:assemblyId/logo", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const projectId = Number(req.params.id);
  const videoId = Number(req.params.videoId);
  const assemblyId = Number(req.params.assemblyId);
  const assetId = Number(req.body?.assetId);
  if (![projectId, videoId, assemblyId, assetId].every(Number.isSafeInteger)) {
    res.status(400).json({ error: "Invalid project, video, assembly, or logo asset ID" });
    return;
  }
  const [video] = await db.select({ id: videosTable.id, videoUrl: videosTable.videoUrl }).from(videosTable)
    .where(and(eq(videosTable.id, videoId), eq(videosTable.projectId, projectId)));
  if (!video) { res.status(404).json({ error: "Video not found" }); return; }
  const [assembly] = await db.select().from(commercialAssembliesTable)
    .where(and(eq(commercialAssembliesTable.id, assemblyId), eq(commercialAssembliesTable.videoId, videoId), eq(commercialAssembliesTable.status, "complete")));
  if (!assembly?.videoUrl) { res.status(404).json({ error: "Completed video render not found" }); return; }
  const [asset] = await db.select().from(assetsTable)
    .where(and(eq(assetsTable.id, assetId), eq(assetsTable.projectId, projectId)));
  if (!asset?.url || asset.mimeType?.toLowerCase() !== "image/png") {
    res.status(422).json({ error: "Choose a PNG logo attached to this project" });
    return;
  }
  try {
    const logo = await fetchStoredObject(asset.url, "Logo asset");
    if (logo.length < 26 || logo.length > 10 * 1024 * 1024 ||
      !logo.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
      logo.toString("ascii", 12, 16) !== "IHDR" || ![4, 6].includes(logo[25]!)) {
      res.status(422).json({ error: "Choose a transparent PNG logo" });
      return;
    }
    // Re-applying a logo must REPLACE the previous one, never stack a second
    // crest on top. Walk the source chain back to the newest assembly that does
    // not already carry a logo (a caption-only node, or the base render) and
    // composite onto that, so any captions are preserved while the old logo is
    // dropped.
    let baseAssembly: typeof assembly | null = assembly;
    const seen = new Set<number>();
    while (baseAssembly && !seen.has(baseAssembly.id)) {
      seen.add(baseAssembly.id);
      const opts = (baseAssembly.options ?? {}) as Record<string, unknown>;
      if (!opts.postRenderLogo && !opts.logoUrl) break; // logo-free ancestor found
      const nextId = typeof opts.sourceAssemblyId === "number" ? opts.sourceAssemblyId : null;
      if (!nextId) { baseAssembly = null; break; }
      const [next] = await db.select().from(commercialAssembliesTable)
        .where(and(eq(commercialAssembliesTable.id, nextId), eq(commercialAssembliesTable.videoId, videoId)));
      baseAssembly = next ?? null;
    }
    // Candidates, cheapest-first: the logo-free ancestor we just walked to, then
    // the video's own render. resolveLogoFreeSource additionally prefers the
    // pipeline's recorded pre-logo render, so a badge is never composited on top
    // of an existing badge (which is what disfigured the logo on re-apply).
    const source = await resolveLogoFreeSource(videoId, [baseAssembly?.videoUrl, video.videoUrl]);
    if (!source.pristine || !source.url) {
      logger.warn({ projectId, videoId, assemblyId, assetId }, "[assemble] Refusing to stack a logo on already-badged footage");
      res.status(409).json({
        error: "This render already has a logo burned in",
        message: "Re-applying would draw a second logo on top of the first. Re-render the video to place the logo again, or download the current export.",
      });
      return;
    }
    const logoInputUrl = source.url.startsWith("grok-object://")
      ? await resolveCompletedVideoUrl(projectId, videoId, source.url)
      : await refreshAssemblyUrl(source.url);

    const result = await compositeLogoOnVideo(logoInputUrl, logo, {
      projectId,
      videoId,
      x: Number.isFinite(req.body?.x) ? Math.min(1, Math.max(0, req.body.x)) : 0.82,
      y: Number.isFinite(req.body?.y) ? Math.min(1, Math.max(0, req.body.y)) : 0.82,
      scale: Number.isFinite(req.body?.scale) ? Math.min(1, Math.max(0.02, req.body.scale)) : 0.2,
    });
    const [logoAssembly] = await db.insert(commercialAssembliesTable).values({
      videoId, outputFormat: assembly.outputFormat, status: "complete", videoUrl: result.url,
      durationSec: assembly.durationSec, fileSizeBytes: result.bytes,
      options: { postRenderLogo: { assetId, x: req.body?.x ?? 0.82, y: req.body?.y ?? 0.82, scale: req.body?.scale ?? 0.2 }, sourceAssemblyId: assemblyId, processing: "ffmpeg-only" },
      completedAt: new Date(),
    }).returning({ id: commercialAssembliesTable.id });
    res.json({ ...result, assemblyId: logoAssembly!.id, sourceAssemblyId: assemblyId, processing: "ffmpeg-only" });
  } catch (error) {
    logger.error({ projectId, videoId, assemblyId, assetId, error: error instanceof Error ? error.message : String(error) }, "[assemble] Post-render logo export failed");
    res.status(502).json({ error: "Could not export the video with this logo. Please try again." });
  }
});



//
// ── POST /projects/:id/logo-assets ───────────────────────────────────────────
// Upload a transparent PNG logo directly into the project's asset library so
// the Post-render logo section never has to leave Commercial Studio. Multipart
// field name is "logo". Returns the created asset row (same shape as GET
// /projects/:id/assets) so the picker can select it immediately.
const logoAssetUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ok = /^image\/png$/i.test(file.mimetype) || /\.png$/i.test(file.originalname);
    if (!ok) { cb(new Error("Only transparent PNG logos are supported")); return; }
    cb(null, true);
  },
});

router.post(
  "/projects/:id/logo-assets",
  logoAssetUpload.single("logo"),
  async (req, res) => {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const projectId = Number(req.params.id);
    if (!Number.isSafeInteger(projectId)) { res.status(400).json({ error: "Invalid project ID" }); return; }
    if (!req.file) { res.status(400).json({ error: "No PNG logo file provided" }); return; }

    const png = req.file.buffer;
    const isPng = png.length >= 26 &&
      png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
      png.toString("ascii", 12, 16) === "IHDR" && [4, 6].includes(png[25]!);
    if (!isPng || !hasPngTransparency(png)) {
      res.status(422).json({ error: "Logo must be a transparent PNG (RGBA). Flattened JPEG/PNG backgrounds are rejected." });
      return;
    }

    const bucketId = process.env.DEFAULT_OBJECT_STORAGE_BUCKET_ID;
    if (!bucketId) { res.status(503).json({ error: "Object storage not configured" }); return; }

    try {
      const safeName = req.file.originalname.replace(/[^\w.\- ]+/g, "_").slice(0, 120) || "logo.png";
      const objectName = `assets/project-${projectId}/logos/${randomUUID()}-${safeName}`;
      await objectStorageClient.bucket(bucketId).file(objectName).save(png, {
        metadata: { contentType: "image/png" },
      });
      const url = await signObjectURL({ bucketName: bucketId, objectName, method: "GET", ttlSec: 86_400 });
      const [asset] = await db.insert(assetsTable).values({
        projectId,
        type: "logo",
        name: safeName,
        url,
        mimeType: "image/png",
        fileSize: req.file.size,
      }).returning();
      logger.info({ projectId, assetId: asset!.id, bytes: req.file.size }, "[assemble] Logo asset uploaded from Commercial Studio");
      res.status(201).json({ ...asset, createdAt: asset!.createdAt.toISOString() });
    } catch (error) {
      logger.error({ projectId, error: error instanceof Error ? error.message : String(error) }, "[assemble] Logo asset upload failed");
      res.status(502).json({ error: "Could not store the logo. Please try again." });
    }
  },
);

// Serve a stored asset's bytes through the API server (re-signs the object URL
// on demand). The picker uses this for previews because the persisted signed
// URL in assets.url expires after 24 hours and would render a broken image.
router.get("/projects/:id/assets/:assetId/content", async (req, res) => {
  const projectId = Number(req.params.id);
  const assetId = Number(req.params.assetId);
  if (![projectId, assetId].every(Number.isSafeInteger)) { res.status(400).json({ error: "Invalid IDs" }); return; }
  const [asset] = await db.select().from(assetsTable)
    .where(and(eq(assetsTable.id, assetId), eq(assetsTable.projectId, projectId)));
  if (!asset?.url) { res.status(404).json({ error: "Asset not found" }); return; }
  try {
    const upstream = await fetch(await refreshAssemblyUrl(asset.url), { signal: AbortSignal.timeout(30_000) });
    if (!upstream.ok) { res.status(502).json({ error: `Asset unavailable upstream (${upstream.status})` }); return; }
    res.setHeader("Content-Type", asset.mimeType ?? "application/octet-stream");
    res.setHeader("Cache-Control", "private, max-age=3600");
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.send(buf);
  } catch (error) {
    logger.error({ assetId, error: error instanceof Error ? error.message : String(error) }, "[assemble] Asset content proxy failed");
    res.status(502).json({ error: "Could not load this asset" });
  }
});

// Primary Commercial Studio logo export path: apply a customer-supplied
// transparent PNG to an already completed render; no AI is called.
router.post("/projects/:id/videos/:videoId/logo", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const projectId = Number(req.params.id);
  const videoId = Number(req.params.videoId);
  const assetId = Number(req.body?.assetId);
  if (![projectId, videoId, assetId].every(Number.isSafeInteger)) {
    res.status(400).json({ error: "Invalid project, video, or logo asset ID" });
    return;
  }
  const [video] = await db.select().from(videosTable)
    .where(and(eq(videosTable.id, videoId), eq(videosTable.projectId, projectId)));
  if (!video?.videoUrl || video.renderStatus !== "complete") {
    res.status(404).json({ error: "Completed video render not found" });
    return;
  }
  const [asset] = await db.select().from(assetsTable)
    .where(and(eq(assetsTable.id, assetId), eq(assetsTable.projectId, projectId)));
  if (!asset?.url || asset.mimeType?.toLowerCase() !== "image/png") {
    res.status(422).json({ error: "Choose a PNG logo attached to this project" });
    return;
  }
  if ((asset.fileSize ?? 0) > 10 * 1024 * 1024) {
    res.status(422).json({ error: "Logo file must be 10 MB or smaller" });
    return;
  }
  try {
    const declaredSize = asset.fileSize ?? 0;
    if (declaredSize > 10 * 1024 * 1024) {
      res.status(422).json({ error: "Logo file must be 10 MB or smaller" });
      return;
    }
    const logo = await fetchStoredObject(asset.url, "Logo asset");
    if (logo.length > 10 * 1024 * 1024) {
      res.status(422).json({ error: "Logo file must be 10 MB or smaller" });
      return;
    }
    if (logo.length < 26 || logo.length > 10 * 1024 * 1024 ||
      !logo.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
      logo.toString("ascii", 12, 16) !== "IHDR" || !hasPngTransparency(logo)) {
      res.status(422).json({ error: "Choose a transparent PNG logo under 10 MB" });
      return;
    }
    // Never burn a badge onto footage that already carries one. The Grok
    // pipeline overwrites videos.videoUrl with the logo'd composite, so applying
    // a second time would draw a new crest directly on top of the existing one -
    // the disfigurement reported when Apply-to-render is clicked repeatedly.
    const source = await resolveLogoFreeSource(videoId, [video.videoUrl]);
    if (!source.pristine || !source.url) {
      logger.warn({ projectId, videoId, assetId }, "[assemble] Refusing to stack a logo on already-badged footage");
      res.status(409).json({
        error: "This render already has a logo burned in",
        message: "Re-applying would draw a second logo on top of the first. Re-render the video to place the logo again, or download the current export.",
      });
      return;
    }
    const result = await compositeLogoOnVideo(await resolveCompletedVideoUrl(projectId, videoId, source.url), logo, {
      projectId, videoId,
      x: typeof req.body?.x === "number" ? Math.min(1, Math.max(0, req.body.x)) : 0.82,
      y: typeof req.body?.y === "number" ? Math.min(1, Math.max(0, req.body.y)) : 0.82,
      scale: typeof req.body?.scale === "number" ? Math.min(1, Math.max(0.02, req.body.scale)) : 0.2,
    });
    const [exported] = await db.insert(commercialAssembliesTable).values({
      videoId,
      outputFormat: video.aspectRatio === "9:16" || video.aspectRatio === "4:5" ? "vertical" : video.aspectRatio === "1:1" ? "square" : "landscape",
      status: "complete", videoUrl: result.url, durationSec: video.duration == null ? null : String(video.duration),
      fileSizeBytes: result.bytes,
      options: { postRenderLogo: { assetId, x: req.body?.x ?? 0.82, y: req.body?.y ?? 0.82, scale: req.body?.scale ?? 0.2 }, processing: "ffmpeg-only" },
      completedAt: new Date(),
    }).returning({ id: commercialAssembliesTable.id });
    res.json({ ...result, assemblyId: exported!.id, sourceVideoId: videoId, processing: "ffmpeg-only" });
  } catch (error) {
    logger.error({ projectId, videoId, assetId, error: error instanceof Error ? error.message : String(error) }, "[assemble] Post-render logo export failed");
    res.status(502).json({ error: "Could not export the video with this logo. Please try again." });
  }
});

// Post-render caption burn-in: reviewed-transcript captions composited onto an
// already completed render via FFmpeg/libass. No AI is invoked, so caption
// placement/style/scale changes never incur model charges - they re-encode the
// existing MP4 exactly like the post-render logo pass.
const VALID_CAPTION_PRESETS = [
  "clean", "boldPop", "karaoke", "neonGlow", "cinematic", "gradientChip", "retroVHS", "socialBubble",
];

function parseCaptionOptions(body: Record<string, unknown>): { preset: CaptionPreset; x: number; y: number; scale: number } {
  const clampNum = (v: unknown, min: number, max: number, fallback: number): number =>
    typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;
  return {
    preset: VALID_CAPTION_PRESETS.includes(String(body.captionPreset ?? ""))
      ? (body.captionPreset as CaptionPreset)
      : "clean",
    x: clampNum(body.captionX, 0, 1, 0.5),
    y: clampNum(body.captionY, 0, 1, 0.85),
    scale: clampNum(body.captionScale, 0.25, 3.0, 1.0),
  };
}

function assertCaptionsReviewable(video: { transcriptStatus?: string | null; dialogueTranscript?: unknown }): string | null {
  // A reviewed/transcribed transcript (transcriptStatus ready|accepted) is
  // preferred, but the caption preview is built from this same dialogueTranscript,
  // so any timed dialogue is burnable. Require only that a timing array exists -
  // otherwise the preview works while "Apply" 422s, which is what users hit.
  const hasTranscript = Array.isArray(video.dialogueTranscript) && video.dialogueTranscript.length > 0;
  if (!hasTranscript) return "Captions need a timed transcript. Generate the video's dialogue (or transcribe the audio) before exporting captions.";
  const UNCLEAR_RE = /\[(?:unclear|inaudible|mumbled|\?)\]/i;
  const unclearCount = (video.dialogueTranscript as Array<{ text?: string }>).filter(s => UNCLEAR_RE.test(s?.text ?? "")).length;
  if (unclearCount > 0) return `${unclearCount} caption segment(s) contain uncertain transcription (marked [unclear]). Open the caption editor, replay the audio, and correct or accept the wording before exporting.`;
  return null;
}

// Primary caption path: burn reviewed-transcript captions onto the video's
// completed render. Mirrors POST /videos/:videoId/logo.
router.post("/projects/:id/videos/:videoId/captions", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const projectId = Number(req.params.id);
  const videoId = Number(req.params.videoId);
  if (![projectId, videoId].every(Number.isSafeInteger)) {
    res.status(400).json({ error: "Invalid project or video ID" });
    return;
  }
  const [video] = await db.select().from(videosTable)
    .where(and(eq(videosTable.id, videoId), eq(videosTable.projectId, projectId)));
  if (!video?.videoUrl || video.renderStatus !== "complete") {
    res.status(404).json({ error: "Completed video render not found" });
    return;
  }
  const gate = assertCaptionsReviewable(video);
  if (gate) { res.status(422).json({ error: "Captions require a reviewed transcript", message: gate }); return; }
  const { preset, x, y, scale } = parseCaptionOptions((req.body ?? {}) as Record<string, unknown>);
  try {
    const result = await compositeCaptionsOnVideo(
      await resolveCompletedVideoUrl(projectId, videoId, video.videoUrl),
      video.dialogueTranscript as Parameters<typeof compositeCaptionsOnVideo>[1],
      { projectId, videoId, preset, x, y, scale },
    );
    const [exported] = await db.insert(commercialAssembliesTable).values({
      videoId,
      outputFormat: video.aspectRatio === "9:16" || video.aspectRatio === "4:5" ? "vertical" : video.aspectRatio === "1:1" ? "square" : "landscape",
      status: "complete", videoUrl: result.url, durationSec: video.duration == null ? null : String(video.duration),
      fileSizeBytes: result.bytes,
      options: { postRenderCaptions: { preset, x, y, scale }, processing: "ffmpeg-only" },
      completedAt: new Date(),
    }).returning({ id: commercialAssembliesTable.id });
    res.json({ ...result, assemblyId: exported!.id, sourceVideoId: videoId, processing: "ffmpeg-only" });
  } catch (error) {
    logger.error({ projectId, videoId, error: error instanceof Error ? error.message : String(error) }, "[assemble] Post-render caption export failed");
    res.status(502).json({ error: "Could not export the video with captions. Please try again." });
  }
});

// Chained caption path: burn captions onto an existing completed assembly so it
// composes with a post-render logo (apply logo, then captions, or vice versa).
router.post("/projects/:id/videos/:videoId/assemblies/:assemblyId/captions", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const projectId = Number(req.params.id);
  const videoId = Number(req.params.videoId);
  const assemblyId = Number(req.params.assemblyId);
  if (![projectId, videoId, assemblyId].every(Number.isSafeInteger)) {
    res.status(400).json({ error: "Invalid project, video, or assembly ID" });
    return;
  }
  const [video] = await db.select().from(videosTable)
    .where(and(eq(videosTable.id, videoId), eq(videosTable.projectId, projectId)));
  if (!video) { res.status(404).json({ error: "Video not found" }); return; }
  const [assembly] = await db.select().from(commercialAssembliesTable)
    .where(and(eq(commercialAssembliesTable.id, assemblyId), eq(commercialAssembliesTable.videoId, videoId), eq(commercialAssembliesTable.status, "complete")));
  if (!assembly?.videoUrl) { res.status(404).json({ error: "Completed video render not found" }); return; }
  const gate = assertCaptionsReviewable(video);
  if (gate) { res.status(422).json({ error: "Captions require a reviewed transcript", message: gate }); return; }
  const { preset, x, y, scale } = parseCaptionOptions((req.body ?? {}) as Record<string, unknown>);
  try {
    const result = await compositeCaptionsOnVideo(
      await refreshAssemblyUrl(assembly.videoUrl),
      video.dialogueTranscript as Parameters<typeof compositeCaptionsOnVideo>[1],
      { projectId, videoId, preset, x, y, scale },
    );
    const [exported] = await db.insert(commercialAssembliesTable).values({
      videoId, outputFormat: assembly.outputFormat, status: "complete", videoUrl: result.url,
      durationSec: assembly.durationSec, fileSizeBytes: result.bytes,
      options: { postRenderCaptions: { preset, x, y, scale }, sourceAssemblyId: assemblyId, processing: "ffmpeg-only" },
      completedAt: new Date(),
    }).returning({ id: commercialAssembliesTable.id });
    res.json({ ...result, assemblyId: exported!.id, sourceAssemblyId: assemblyId, processing: "ffmpeg-only" });
  } catch (error) {
    logger.error({ projectId, videoId, assemblyId, error: error instanceof Error ? error.message : String(error) }, "[assemble] Post-render caption export failed");
    res.status(502).json({ error: "Could not export the video with captions. Please try again." });
  }
});

router.param("id", requireProjectOwnershipParam());

// ── Automatic branded end card: derived copy + live preview ──────────────────
// The card is part of the assembled commercial; these two routes let the
// studio show exactly what will be appended (and let customers override the
// headline / CTA / website or disable it) without triggering a render.

const END_CARD_FORMATS: Record<OutputFormat, { width: number; height: number }> = {
  landscape: { width: 1920, height: 1080 },
  square: { width: 1080, height: 1080 },
  vertical: { width: 1080, height: 1920 },
};

// The studio renders 4:5 as well as the three assembly formats, so the preview
// accepts the exact aspect the render will use rather than approximating it.
const END_CARD_ASPECT_DIMS: Record<string, { width: number; height: number }> = {
  "16:9": { width: 1920, height: 1080 },
  "9:16": { width: 1080, height: 1920 },
  "1:1": { width: 1080, height: 1080 },
  "4:5": { width: 1080, height: 1350 },
};

function endCardPreviewDims(format: OutputFormat, aspectRaw: unknown): { width: number; height: number } {
  const byAspect = END_CARD_ASPECT_DIMS[String(aspectRaw ?? "")];
  return byAspect ?? END_CARD_FORMATS[format] ?? END_CARD_FORMATS.landscape;
}

async function buildEndCardPreview(
  projectId: number,
  rawOptions: Record<string, unknown>,
  format: OutputFormat,
  aspectRaw?: unknown,
  extra: { videoId?: number | null } = {},
): Promise<{
  png: Buffer;
  content: Awaited<ReturnType<typeof resolveEndCardRender>>["content"];
  design: Awaited<ReturnType<typeof resolveEndCardRender>>["design"];
  dims: { width: number; height: number };
  aspect: string;
}> {
  const [project] = await db
    .select({ logoUrl: projectsTable.logoUrl })
    .from(projectsTable)
    .where(eq(projectsTable.id, projectId));
  const signedLogo = await resolveProjectLogoUrl(projectId, project?.logoUrl ?? null);
  const opts = normalizeEndCardOptions({ ...rawOptions, durationSec: rawOptions.durationSec });
  const dims = endCardPreviewDims(format, aspectRaw);
  const aspect = String(aspectRaw ?? "") in END_CARD_ASPECT_DIMS
    ? String(aspectRaw)
    : dims.width >= dims.height * 1.2 ? "16:9" : dims.height >= dims.width * 1.2 ? "9:16" : dims.width > dims.height ? "4:5" : "1:1";

  // Same creative lock the export uses, so the preview IS the outro that lands
  // in the file - never merely a lookalike.
  let videoStyle: string | null = null;
  if (extra.videoId) {
    const [v] = await db
      .select({ plan: videosTable.cinematicPlan })
      .from(videosTable)
      .where(eq(videosTable.id, extra.videoId));
    try {
      videoStyle = (JSON.parse(v?.plan ?? "{}") as { visualStyle?: string }).visualStyle ?? null;
    } catch { videoStyle = null; }
  }
  const resolved = await resolveEndCardRender({
    projectId,
    options: opts,
    signedLogoUrl: signedLogo,
    dims,
    aspectRatio: aspect,
    videoStyle,
    seed: endCardSeed(projectId, aspect),
  });
  const settled = await renderEndCardFrame(resolved.design, 1, resolved.logoLayer).catch(() => null);
  const png = settled ?? (await renderEndCardFrame(resolved.design, 0.999, null));
  return {
    png,
    // "hasCustomLogo" must mean the real logo is IN the card, not merely that a
    // logo URL existed - an expired asset URL used to report true and then
    // render initials.
    content: { ...resolved.content, logoSignedUrl: resolved.logoLayer ? resolved.content.logoSignedUrl : null },
    design: resolved.design,
    dims,
    aspect,
  };
}

router.get("/projects/:id/endcard", async (req, res): Promise<void> => {
  const projectId = parseInt(req.params.id ?? "", 10);
  if (isNaN(projectId)) { res.status(400).json({ error: "Invalid project id" }); return; }
  try {
    const q = req.query as Record<string, unknown>;
    const fmtRaw = String(q.format ?? "");
    const format: OutputFormat = VALID_FORMATS.includes(fmtRaw as OutputFormat) ? (fmtRaw as OutputFormat) : "landscape";
    const videoIdRaw = Number(q.videoId);
    const videoId = Number.isSafeInteger(videoIdRaw) && videoIdRaw > 0 ? videoIdRaw : null;
    const { png, content, design, dims } = await buildEndCardPreview(projectId, {
      headline: q.headline,
      cta: q.cta,
      website: q.website,
      style: q.style,
      logoScale: q.logoScale,
    }, format, q.aspect, { videoId });
    // Small inline preview (max 640px wide) so the studio can show it cheaply.
    const sharp = (await import("sharp")).default;
    const thumb = await sharp(png).resize({ width: Math.min(640, dims.width) }).png().toBuffer();
    res.json({
      content: {
        brandName: content.brandName,
        headline: content.headline,
        headlineLines: content.headlineLines,
        cta: content.cta,
        website: content.website,
        phone: content.phone,
        language: content.language,
        palette: content.palette,
        overridden: content.overridden,
        hasCustomLogo: Boolean(content.logoSignedUrl),
      },
      style: design.style,
      requestedStyle: design.styleExplicit ? design.style : "auto",
      styles: END_CARD_STYLES,
      defaultDurationSec: END_CARD_DEFAULT_DURATION,
      fadeSec: END_CARD_FADE_SEC,
      previewDataUrl: `data:image/png;base64,${thumb.toString("base64")}`,
    });
  } catch (err) {
    logger.error({ err, projectId }, "[endcard] preview failed");
    res.status(500).json({ error: "Could not build the end card preview" });
  }
});

router.get("/projects/:id/endcard/preview.png", async (req, res): Promise<void> => {
  const projectId = parseInt(req.params.id ?? "", 10);
  if (isNaN(projectId)) { res.status(400).json({ error: "Invalid project id" }); return; }
  try {
    const q = req.query as Record<string, unknown>;
    const fmtRaw = String(q.format ?? "");
    const format: OutputFormat = VALID_FORMATS.includes(fmtRaw as OutputFormat) ? (fmtRaw as OutputFormat) : "landscape";
    // videoId matters: the video's own artistic style feeds Smart Auto, so a
    // full-resolution preview that ignored it would show a different design
    // than the one the export actually uses.
    const videoIdRaw = Number(q.videoId);
    const videoId = Number.isSafeInteger(videoIdRaw) && videoIdRaw > 0 ? videoIdRaw : null;
    const { png } = await buildEndCardPreview(projectId, {
      headline: q.headline,
      cta: q.cta,
      website: q.website,
      style: q.style,
      logoScale: q.logoScale,
    }, format, q.aspect, { videoId });
    res.setHeader("Content-Type", "image/png");
    res.setHeader("Cache-Control", "no-store");
    res.send(png);
  } catch (err) {
    logger.error({ err, projectId }, "[endcard] preview png failed");
    res.status(500).json({ error: "Could not build the end card preview" });
  }
});

// ── POST /projects/:id/videos/:videoId/endcard ────────────────────────────────
// Post-render "Apply Branded End Card": appends the animated branded outro to an
// ALREADY GENERATED commercial using the same FFmpeg pipeline as the render-time
// card. No AI provider is contacted, so this never charges the wallet and never
// deducts generation quota - it only re-encodes existing footage. Re-applying
// rebuilds from the recorded card-free source, so cards never stack.
router.post("/projects/:id/videos/:videoId/endcard", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const projectId = Number(req.params.id);
  const videoId = Number(req.params.videoId);
  if (![projectId, videoId].every(Number.isSafeInteger)) {
    res.status(400).json({ error: "Invalid project or video ID" });
    return;
  }
  const [video] = await db.select().from(videosTable)
    .where(and(eq(videosTable.id, videoId), eq(videosTable.projectId, projectId)));
  if (!video?.videoUrl || video.renderStatus !== "complete") {
    res.status(404).json({ error: "Completed video render not found" });
    return;
  }
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (body.enabled === false) {
    res.status(422).json({ error: "Turn the branded end card on to apply it" });
    return;
  }
  const opts = normalizeEndCardOptions(body);
  try {
    const source = await resolveEndCardFreeSource(videoId, [video.videoUrl]);
    if (!source.pristine || !source.url) {
      logger.warn({ projectId, videoId }, "[endcard] Refusing to stack a second end card");
      res.status(409).json({
        error: "This render already ends with a branded end card",
        message: "Re-applying would append a second outro. Download the current export, or re-render the commercial to rebuild the ending.",
      });
      return;
    }
    const aspect = video.aspectRatio ?? "16:9";
    const fetchable = await resolveCompletedVideoUrl(projectId, videoId, source.url);
    const result = await appendEndCardToVideoDetailed({
      videoUrl: fetchable,
      projectId,
      videoId,
      provider: "grok",
      options: opts,
      seed: endCardSeed(projectId, aspect),
    });
    if (!result) {
      res.status(502).json({ error: "Could not append the branded end card. Please try again." });
      return;
    }
    // Remember the card-free original so any later application starts from it.
    await persistPreEndCardUrl(videoId, source.url);

    const outputFormat: OutputFormat =
      aspect === "9:16" || aspect === "4:5" ? "vertical" : aspect === "1:1" ? "square" : "landscape";
    const storedOptions = {
      postRenderEndCard: {
        durationSec: opts.durationSec,
        style: result.style,
        headline: result.headline,
        cta: result.cta,
        website: result.website,
        hasLogo: result.hasLogo,
        aspectRatio: aspect,
      },
      processing: "ffmpeg-only",
    } as unknown as AssemblyOptions;

    // One live end-card export per video: a re-apply supersedes the previous
    // export instead of piling up rows (and duplicate downloads) in the studio.
    const existing = await db.select({ id: commercialAssembliesTable.id, options: commercialAssembliesTable.options })
      .from(commercialAssembliesTable)
      .where(eq(commercialAssembliesTable.videoId, videoId));
    const prior = existing.find(row => Boolean((row.options as { postRenderEndCard?: unknown } | null)?.postRenderEndCard));

    let assemblyId: number;
    if (prior) {
      await db.update(commercialAssembliesTable).set({
        status: "complete",
        outputFormat: outputFormat as "landscape" | "square" | "vertical",
        videoUrl: result.ref,
        durationSec: String(result.totalDurationSec.toFixed(2)),
        fileSizeBytes: result.bytes,
        options: storedOptions,
        errorMessage: null,
        completedAt: new Date(),
      }).where(eq(commercialAssembliesTable.id, prior.id));
      assemblyId = prior.id;
    } else {
      const [inserted] = await db.insert(commercialAssembliesTable).values({
        videoId,
        outputFormat: outputFormat as "landscape" | "square" | "vertical",
        status: "complete",
        videoUrl: result.ref,
        durationSec: String(result.totalDurationSec.toFixed(2)),
        fileSizeBytes: result.bytes,
        options: storedOptions,
        completedAt: new Date(),
      }).returning({ id: commercialAssembliesTable.id });
      assemblyId = inserted!.id;
    }

    logger.info(
      {
        projectId, videoId, assemblyId, style: result.style,
        mainDurationSec: result.mainDurationSec, totalDurationSec: result.totalDurationSec,
        hasLogo: result.hasLogo, bytes: result.bytes,
      },
      "[endcard] Branded end card applied to existing render (ffmpeg only)",
    );

    res.json({
      url: result.ref,
      assemblyId,
      downloadUrl: `/api/projects/${projectId}/videos/${videoId}/assemblies/${assemblyId}/download`,
      sourceVideoId: videoId,
      processing: "ffmpeg-only",
      style: result.style,
      headline: result.headline,
      headlineLines: result.headlineLines,
      cta: result.cta,
      website: result.website,
      hasLogo: result.hasLogo,
      width: result.width,
      height: result.height,
      mainDurationSec: result.mainDurationSec,
      durationSec: result.totalDurationSec,
      fileSizeBytes: result.bytes,
      replaced: Boolean(prior),
    });
  } catch (error) {
    logger.error(
      { projectId, videoId, error: error instanceof Error ? error.message : String(error) },
      "[assemble] Post-render end card export failed",
    );
    res.status(502).json({ error: "Could not export the video with the branded end card. Please try again." });
  }
});

// ── POST /projects/:id/videos/:videoId/assemble ───────────────────────────────
router.post("/projects/:id/videos/:videoId/assemble", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const projectId = parseInt(req.params.id, 10);
  const videoId = parseInt(req.params.videoId, 10);
  if (isNaN(projectId) || isNaN(videoId)) {
    res.status(400).json({ error: "Invalid project or video ID" });
    return;
  }

  // ── Check requirements ──────────────────────────────────────────────────────
  const { ready, missing } = checkAssemblerRequirements();
  if (!ready) {
    // Full detail (may reference internal vendors/infra) stays server-side only.
    logger.error({ missing }, "[assemble] Assembly pipeline unavailable - missing configuration");
    res.status(503).json({
      error: "Video assembly is temporarily unavailable",
      message: "Please try again later or contact support if this persists.",
    });
    return;
  }

  // ── Verify video ownership ─────────────────────────────────────────────────
  const [video] = await db
    .select()
    .from(videosTable)
    .where(and(eq(videosTable.id, videoId), eq(videosTable.projectId, projectId)));
  if (!video) {
    res.status(404).json({ error: "Video not found" });
    return;
  }

  // ── Validate scenes are all complete ──────────────────────────────────────
  const scenes = await db
    .select()
    .from(klingSceneJobsTable)
    .where(eq(klingSceneJobsTable.videoId, videoId))
    .orderBy(klingSceneJobsTable.sceneIndex);

  if (scenes.length === 0) {
    res.status(422).json({
      error: "No scenes available",
      message: "Generate scenes first using POST /scenes/generate",
    });
    return;
  }

  const notReady = scenes.filter(s => s.status !== "succeed");
  if (notReady.length > 0) {
    res.status(422).json({
      error: "Not all scenes are complete",
      message: `${notReady.length} scene(s) are not yet complete. All scenes must succeed before assembly.`,
      notReady: notReady.map(s => ({
        sceneIndex: s.sceneIndex,
        sceneName: s.sceneName,
        status: s.status,
      })),
    });
    return;
  }

  // ── Parse and validate options ─────────────────────────────────────────────
  const body = req.body as Record<string, unknown>;

  const requestedFormats: OutputFormat[] = Array.isArray(body.outputFormats)
    ? (body.outputFormats as string[]).filter((f): f is OutputFormat => VALID_FORMATS.includes(f as OutputFormat))
    : ["landscape"];

  if (requestedFormats.length === 0) {
    res.status(400).json({
      error: "Invalid outputFormats",
      valid: VALID_FORMATS,
      message: "Provide at least one valid output format: landscape, square, or vertical",
    });
    return;
  }

  const transitionType = VALID_TRANSITIONS.includes(String(body.transitionType ?? ""))
    ? String(body.transitionType)
    : "fade";

  const transitionDuration = typeof body.transitionDuration === "number"
    ? Math.min(Math.max(body.transitionDuration, 0.1), 1.5)
    : 0.5;

  const logoPosition = VALID_POSITIONS.includes(String(body.logoPosition ?? ""))
    ? String(body.logoPosition)
    : "br";

  const logoOpacity = typeof body.logoOpacity === "number"
    ? Math.min(Math.max(body.logoOpacity, 0), 1)
    : 0.85;

  // Caption burn-in is opt-in (default: false - clean MP4, browser overlay in UI).
  const captionsEnabled = body.captionsEnabled === true;

  // Captions must come from the REVIEWED actual-audio transcript. Never silently
  // substitute the approved script or per-scene narrationLine for the spoken
  // words. Require a transcript whose timing has been reviewed before burning.
  if (captionsEnabled) {
    const reviewed = (video.transcriptStatus === "ready" || video.transcriptStatus === "accepted")
      && Array.isArray(video.dialogueTranscript)
      && video.dialogueTranscript.length > 0;
    if (!reviewed) {
      res.status(422).json({
        error: "Captions require a reviewed transcript",
        message: "Transcribe the actual audio and review/correct the transcript (including timing) before exporting captions.",
      });
      return;
    }
    // Unresolved uncertain speech must never burn onto a finished video. A
    // segment marked [unclear]/[inaudible]/[mumbled]/[?] means the transcription
    // was not reliably understood - block the export until the customer corrects
    // or accepts it in the caption editor. This is the honesty guard: no silent
    // word substitution, no "[unclear]" burned into the final MP4.
    const UNCLEAR_RE = /\[(?:unclear|inaudible|mumbled|\?)\]/i;
    const unclearCount = (video.dialogueTranscript as Array<{ text?: string }> | null ?? []).filter(s => UNCLEAR_RE.test(s?.text ?? "")).length;
    if (unclearCount > 0) {
      res.status(422).json({
        error: "Unclear speech must be reviewed first",
        message: `${unclearCount} caption segment(s) contain uncertain transcription (marked [unclear]). Open the caption editor, replay the audio, and correct or accept the wording before exporting.`,
      });
      return;
    }
  }
  const VALID_CAPTION_PRESETS = [
    "clean", "boldPop", "karaoke", "neonGlow", "cinematic", "gradientChip", "retroVHS", "socialBubble",
  ];
  const captionPreset: CaptionPreset = VALID_CAPTION_PRESETS.includes(String(body.captionPreset ?? ""))
    ? (body.captionPreset as CaptionPreset)
    : "clean";

  // Free-form position (0-1, normalized to the full output frame - matches
  // the client's drag-box preview) and font/box scale. Clamped defensively
  // even though ffmpegAssembler.ts clamps again internally.
  const clampNum = (v: unknown, min: number, max: number, fallback: number): number =>
    typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;
  const captionX = clampNum(body.captionX, 0, 1, 0.5);
  const captionY = clampNum(body.captionY, 0, 1, 0.85);
  const captionScale = clampNum(body.captionScale, 0.25, 3.0, 1.0);

  // ── Automatic branded end card (default ON) ────────────────────────────────
  // Copy is derived from the project's existing business intelligence + brand
  // analysis; every field is optional and an empty/omitted value keeps the
  // derived one. enabled:false produces a commercial with no end card.
  const endCard: NormalizedEndCardOptions = normalizeEndCardOptions(body.endCard);

  const options: AssemblyOptions = {
    outputFormats: requestedFormats,
    transitionType: transitionType as AssemblyOptions["transitionType"],
    transitionDuration,
    logoUrl: typeof body.logoUrl === "string" ? body.logoUrl : undefined,
    logoPosition: logoPosition as AssemblyOptions["logoPosition"],
    logoOpacity,
    backgroundMusicUrl: typeof body.backgroundMusicUrl === "string" ? body.backgroundMusicUrl : undefined,
    captionsEnabled,
    captionPreset,
    captionX,
    captionY,
    captionScale,
    endCard,
  };

  // ── Options fingerprint - used for assembly deduplication ──────────────────
  // Dynamic URLs (logoUrl, musicUrl) are intentionally excluded - they are signed
  // URLs that change per-request even for the same asset.
  // captionsEnabled + style are included so clean and captioned renders coexist.
  const optionsFingerprint = createHash("sha256")
    .update(JSON.stringify({
      transitionType: options.transitionType,
      transitionDuration: options.transitionDuration,
      logoPosition: options.logoPosition,
      logoOpacity: options.logoOpacity,
      captionsEnabled,
      captionPreset: captionsEnabled ? captionPreset : null,
      captionX: captionsEnabled ? captionX : null,
      captionY: captionsEnabled ? captionY : null,
      captionScale: captionsEnabled ? captionScale : null,
      hasLogo: !!options.logoUrl,
      hasMusic: !!options.backgroundMusicUrl,
      // Invalidate the cache when the underlying material changes:
      // transcript text/timing, caption renderer version, or the source render.
      transcript: captionsEnabled ? video.dialogueTranscript : null,
      // End-card changes (copy, duration, on/off) produce a distinct render.
      endCard: endCard.enabled
        ? {
            headline: endCard.headline,
            cta: endCard.cta,
            website: endCard.website,
            durationSec: endCard.durationSec,
          }
        : false,
      rendererVersion: CAPTION_RENDERER_VERSION,
      sourceVersion: video.renderCompletedAt?.toISOString()
        ?? video.renderStartedAt?.toISOString()
        ?? video.createdAt.toISOString(),
    }))
    .digest("hex");

  // ── Deduplication: check for existing complete assemblies ──────────────────
  // If a complete assembly exists for each requested format with the same options
  // fingerprint, return it immediately - no FFmpeg needed.
  //
  // Runs even when force=true. force is set both by the user-facing "Retry
  // Assembly" button AND by the client's silent auto-retry-on-timeout logic
  // (commercial-progress.tsx) - and that timeout is a client-side clock that
  // can race a genuinely slow-but-successful encode (this box's encode times
  // and the client's poll budget are close enough that this isn't rare). If
  // force unconditionally skipped this check, a race would spawn a fully
  // redundant re-encode AND - because GET /assemblies reports status from
  // the LATEST row per format - bury the assembly that had just succeeded
  // behind a brand new "processing" row, so the client waits through a
  // second full encode for a video it already had. Always checking first
  // makes retries idempotent against real completions: a genuinely stuck
  // job still gets a fresh attempt (nothing here is "complete" yet), but a
  // race against a real success now resolves instantly instead of doubling
  // the wait.
  type AssemblyRow = typeof commercialAssembliesTable.$inferSelect;
  const cachedByFormat = new Map<OutputFormat, AssemblyRow>();

  const existingAssemblies = await db
    .select()
    .from(commercialAssembliesTable)
    .where(
      and(
        eq(commercialAssembliesTable.videoId, videoId),
        eq(commercialAssembliesTable.status, "complete"),
        inArray(commercialAssembliesTable.outputFormat, requestedFormats),
      ),
    );

  // Build a map: format → existing complete assembly with matching fingerprint
  for (const a of existingAssemblies) {
    const opts = a.options as Record<string, unknown> | null;
    if (opts?.optionsFingerprint === optionsFingerprint) {
      cachedByFormat.set(a.outputFormat as OutputFormat, a);
    }
  }

  // Reuse in-flight (pending/processing) assemblies with the SAME fingerprint so
  // two concurrent identical requests don't cancel + re-queue a duplicate render.
  const inFlightByFormat = new Map<OutputFormat, AssemblyRow>();
  const inFlightAssemblies = await db
    .select()
    .from(commercialAssembliesTable)
    .where(
      and(
        eq(commercialAssembliesTable.videoId, videoId),
        inArray(commercialAssembliesTable.status, ["pending", "processing"]),
      ),
    );
  for (const a of inFlightAssemblies) {
    const opts = a.options as Record<string, unknown> | null;
    if (opts?.optionsFingerprint === optionsFingerprint) {
      inFlightByFormat.set(a.outputFormat as OutputFormat, a);
    }
  }
  const matchingInFlightIds = [...inFlightByFormat.values()].map(a => a.id);

  const formatsNeedingRender = requestedFormats.filter(f => !cachedByFormat.has(f) && !inFlightByFormat.has(f));
  const formatsServedFromCache = requestedFormats.filter(f => cachedByFormat.has(f));

  if (formatsServedFromCache.length > 0) {
    logger.info(
      { videoId, cached: formatsServedFromCache, toRender: formatsNeedingRender, optionsFingerprint: optionsFingerprint.slice(0, 8) },
      "[assemble] Returning cached assemblies for some formats",
    );
  }

  // If ALL formats are cached, skip FFmpeg entirely - but still cancel any
  // stuck pending/processing rows for this video so the polling status is clean.
  if (formatsNeedingRender.length === 0) {
    logger.info(
      { videoId, formats: requestedFormats },
      "[assemble] All formats already assembled with same options - returning cached",
    );
    await db
      .update(commercialAssembliesTable)
      .set({
        status: "cancelled",
        errorMessage: "Superseded by a completed assembly.",
        updatedAt: new Date(),
      } as unknown as typeof commercialAssembliesTable.$inferInsert)
      .where(
        and(
          eq(commercialAssembliesTable.videoId, videoId),
          inArray(commercialAssembliesTable.status, ["pending", "processing"]),
        ),
      );
    res.status(200).json({
      message: "Assemblies already complete - returning cached results",
      videoId,
      formats: requestedFormats,
      cached: true,
      assemblyIds: [...cachedByFormat.values(), ...inFlightByFormat.values()].map(a => a.id),
      assemblies: [...cachedByFormat.values(), ...inFlightByFormat.values()].map(formatAssembly),
    });
    return;
  }

  // ── Cancel any in-flight assemblies for this video (re-render request) ─────
  await db
    .update(commercialAssembliesTable)
    .set({ status: "cancelled" } as unknown as typeof commercialAssembliesTable.$inferInsert)
    .where(
      and(
        eq(commercialAssembliesTable.videoId, videoId),
        inArray(commercialAssembliesTable.status, ["pending", "processing"]),
        ...(matchingInFlightIds.length > 0
          ? [notInArray(commercialAssembliesTable.id, matchingInFlightIds)]
          : []),
      ),
    );

  // ── Create one assembly record per format that needs rendering ─────────────
  const assemblyRows = await db
    .insert(commercialAssembliesTable)
    .values(
      formatsNeedingRender.map(format => ({
        videoId,
        outputFormat: format,
        status: "pending" as const,
        // Store the fingerprint in options so future dedup checks can match it
        options: { ...options as unknown as Record<string, unknown>, optionsFingerprint },
      })),
    )
    .returning();

  const assemblyIds = assemblyRows.map(r => r.id);

  logger.info(
    { videoId, formats: formatsNeedingRender, assemblyIds, optionsFingerprint: optionsFingerprint.slice(0, 8) },
    "[assemble] Assembly jobs created - starting pipeline",
  );

  // Update video render status
  await db
    .update(videosTable)
    .set({ renderStatus: "processing", renderStartedAt: new Date(), renderError: null })
    .where(eq(videosTable.id, videoId));

  // Assembly pipeline. When the dedicated FFmpeg worker is enabled (default),
  // leave the new rows "pending" for the worker to atomically claim + assemble,
  // so CPU-heavy encodes never run inside the API process. The legacy in-process
  // path remains as a rollback escape hatch (FFMPEG_WORKER_MODE="false").
  if (process.env.FFMPEG_WORKER_MODE !== "false") {
    logger.info({ videoId, assemblyIds, formatsNeedingRender }, "[assemble] Queued for FFmpeg worker");
  } else {
    getAssembler()
      .assemble(videoId, assemblyIds, formatsNeedingRender, options)
      .catch(err => {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error({ err, videoId }, "[assemble] Pipeline unhandled error");
        void db
          .update(commercialAssembliesTable)
          .set({
            status: "failed",
            errorMessage: msg.slice(0, 1000),
            completedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(commercialAssembliesTable.videoId, videoId),
              inArray(commercialAssembliesTable.status, ["pending", "processing"]),
            ),
          );
        void db
          .update(videosTable)
          .set({ renderStatus: "failed", renderError: msg.slice(0, 500) })
          .where(eq(videosTable.id, videoId));
      });
  }

  // Include any cached assemblies in the response alongside the newly queued ones
  const allAssemblies = [
    ...assemblyRows.map(formatAssembly),
    ...[...cachedByFormat.values()].map(formatAssembly),
  ];

  res.status(202).json({
    message: "Assembly pipeline started",
    videoId,
    formats: requestedFormats,
    assemblyIds,
    cached: formatsServedFromCache,
    assemblies: allAssemblies,
    options: {
      transitionType,
      transitionDuration,
      captionsEnabled: options.captionsEnabled,
      hasLogo: !!options.logoUrl,
      hasMusic: !!options.backgroundMusicUrl,
      endCard: endCard.enabled
        ? { enabled: true, durationSec: endCard.durationSec, customHeadline: !!endCard.headline, customCta: !!endCard.cta, customWebsite: !!endCard.website }
        : { enabled: false },
    },
  });
});

// ── GET /projects/:id/videos/:videoId/assemblies ──────────────────────────────
router.get("/projects/:id/videos/:videoId/assemblies", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const projectId = parseInt(req.params.id, 10);
  const videoId = parseInt(req.params.videoId, 10);
  if (isNaN(projectId) || isNaN(videoId)) {
    res.status(400).json({ error: "Invalid project or video ID" });
    return;
  }

  const [video] = await db
    .select()
    .from(videosTable)
    .where(and(eq(videosTable.id, videoId), eq(videosTable.projectId, projectId)));
  if (!video) {
    res.status(404).json({ error: "Video not found" });
    return;
  }

  const allAssemblies = await db
    .select()
    .from(commercialAssembliesTable)
    .where(eq(commercialAssembliesTable.videoId, videoId))
    .orderBy(commercialAssembliesTable.createdAt);

  // Post-production variants (logo / captions / end card exports) are NOT render
  // assemblies: mixing them in made a finished enhancement look like a finished
  // render and skewed the progress display. They have their own endpoint.
  const assemblies = allAssemblies.filter((a) => {
    const pipe = ((a.options ?? {}) as { pipeline?: unknown }).pipeline;
    return !pipe;
  });

  // Compute overall status based on the LATEST assembly per format.
  // Earlier failed/cancelled rows from prior attempts are superseded and must
  // not drag the status back to "partial" when a later assembly succeeded.
  const latestByFormat = new Map<string, typeof assemblies[0]>();
  for (const a of assemblies) {
    const cur = latestByFormat.get(a.outputFormat);
    if (!cur || (a.createdAt ?? 0) >= (cur.createdAt ?? 0)) {
      latestByFormat.set(a.outputFormat, a);
    }
  }
  const relevant = [...latestByFormat.values()];

  const total = relevant.length;
  const complete = relevant.filter(a => a.status === "complete").length;
  const failed   = relevant.filter(a => a.status === "failed").length;
  const processing = relevant.filter(a => a.status === "pending" || a.status === "processing").length;

  let overallStatus: "idle" | "processing" | "complete" | "partial" | "failed";
  if (total === 0) overallStatus = "idle";
  else if (processing > 0) overallStatus = "processing";
  else if (failed === total) overallStatus = "failed";
  else if (complete === total) overallStatus = "complete";
  else overallStatus = "partial";

  // Re-sign any GCS videoUrls that may have expired (24-hour TTL).
  // Run all refreshes in parallel so it doesn't add latency per-assembly.
  const refreshedAssemblies = await Promise.all(
    assemblies.map(async a => {
      if (a.status === "complete" && a.videoUrl) {
        return { ...a, videoUrl: await refreshAssemblyUrl(a.videoUrl) };
      }
      return a;
    }),
  );

  res.json({
    videoId,
    overallStatus,
    progress: {
      total,
      complete,
      processing,
      failed,
      percentComplete: total > 0 ? Math.round((complete / total) * 100) : 0,
    },
    assemblies: refreshedAssemblies.map(formatAssembly),
  });
});

// ── GET /projects/:id/videos/:videoId/assemblies/:assemblyId ──────────────────
router.get("/projects/:id/videos/:videoId/assemblies/:assemblyId", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const projectId = parseInt(req.params.id, 10);
  const videoId = parseInt(req.params.videoId, 10);
  const assemblyId = parseInt(req.params.assemblyId, 10);
  if (isNaN(projectId) || isNaN(videoId) || isNaN(assemblyId)) {
    res.status(400).json({ error: "Invalid ID" });
    return;
  }

  const [video] = await db
    .select()
    .from(videosTable)
    .where(and(eq(videosTable.id, videoId), eq(videosTable.projectId, projectId)));
  if (!video) {
    res.status(404).json({ error: "Video not found" });
    return;
  }

  const [assembly] = await db
    .select()
    .from(commercialAssembliesTable)
    .where(
      and(
        eq(commercialAssembliesTable.id, assemblyId),
        eq(commercialAssembliesTable.videoId, videoId),
      ),
    );

  if (!assembly) {
    res.status(404).json({ error: "Assembly not found" });
    return;
  }

  res.json({ assembly: formatAssembly(assembly) });
});

// ── POST /projects/:id/videos/:videoId/music ──────────────────────────────────
// Accepts a multipart audio upload (MP3 / WAV / AAC / M4A, max 80 MB),
// stores it in object storage, and returns a 24-hour signed URL that the
// frontend passes back as backgroundMusicUrl when starting assembly.

const musicUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 80 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ok = /^audio\//i.test(file.mimetype) ||
      /\.(mp3|wav|aac|m4a|ogg|flac)$/i.test(file.originalname);
    cb(null, ok);
  },
});

router.post(
  "/projects/:id/videos/:videoId/music",
  musicUpload.single("music"),
  async (req, res) => {
    const userId = requireUserId(req, res);
    if (!userId) return;

    const projectId = parseInt(String(req.params.id), 10);
    const videoId   = parseInt(String(req.params.videoId), 10);
    if (isNaN(projectId) || isNaN(videoId)) {
      res.status(400).json({ error: "Invalid project or video ID" });
      return;
    }

    if (!req.file) {
      res.status(400).json({ error: "No audio file provided" });
      return;
    }

    const bucketId = process.env.DEFAULT_OBJECT_STORAGE_BUCKET_ID;
    if (!bucketId) {
      res.status(503).json({ error: "Object storage not configured" });
      return;
    }

    // Determine extension from original filename or MIME type
    const mimeExt: Record<string, string> = {
      "audio/mpeg": "mp3", "audio/mp3": "mp3",
      "audio/wav": "wav", "audio/x-wav": "wav",
      "audio/aac": "aac", "audio/m4a": "m4a",
      "audio/mp4": "m4a", "audio/ogg": "ogg",
      "audio/flac": "flac",
    };
    const ext = mimeExt[req.file.mimetype.toLowerCase()] ??
      req.file.originalname.split(".").pop()?.toLowerCase() ?? "mp3";

    const objectName = `renders/music/project-${projectId}/video-${videoId}-${randomUUID()}.${ext}`;
    const bucket = objectStorageClient.bucket(bucketId);
    await bucket.file(objectName).save(req.file.buffer, {
      metadata: { contentType: req.file.mimetype || `audio/${ext}` },
    });

    const url = await signObjectURL({ bucketName: bucketId, objectName, method: "GET", ttlSec: 86_400 });
    res.json({ url, bytes: req.file.size, name: req.file.originalname });
  },
);

// ── GET /projects/:id/videos/:videoId/assemblies/:assemblyId/download ────────
// Proxy the assembled video through the API server with Content-Disposition: attachment.
// This forces a real file-save on mobile Chrome, which ignores the HTML `download`
// attribute on cross-origin GCS signed URLs.

router.get("/projects/:id/videos/:videoId/assemblies/:assemblyId/download", async (req, res) => {
  const projectId  = parseInt(req.params.id, 10);
  const videoId    = parseInt(req.params.videoId, 10);
  const assemblyId = parseInt(req.params.assemblyId, 10);
  if (isNaN(projectId) || isNaN(videoId) || isNaN(assemblyId)) {
    res.status(400).json({ error: "Invalid IDs" });
    return;
  }

  // Verify the video belongs to this project (ownership already checked via router.param)
  const [video] = await db
    .select({ id: videosTable.id })
    .from(videosTable)
    .where(and(eq(videosTable.id, videoId), eq(videosTable.projectId, projectId)));
  if (!video) { res.status(404).json({ error: "Video not found" }); return; }

  const [assembly] = await db
    .select({ videoUrl: commercialAssembliesTable.videoUrl })
    .from(commercialAssembliesTable)
    .where(and(
      eq(commercialAssembliesTable.id, assemblyId),
      eq(commercialAssembliesTable.videoId, videoId),
      eq(commercialAssembliesTable.status, "complete"),
    ));
  if (!assembly?.videoUrl) {
    res.status(404).json({ error: "Assembly not found or not complete" });
    return;
  }

  const signedUrl =
    (await signGrokObjectRef(videoId, assembly.videoUrl)) ??
    (await refreshAssemblyUrl(assembly.videoUrl));
  let upstream: Response;
  try {
    upstream = await fetch(signedUrl, { signal: AbortSignal.timeout(30_000) });
  } catch (err) {
    logger.warn({ err }, "[Download] Failed to fetch from GCS");
    res.status(502).json({ error: "Failed to fetch video from storage" });
    return;
  }
  if (!upstream.ok) {
    res.status(502).json({ error: `Storage returned ${upstream.status}` });
    return;
  }

  res.setHeader("Content-Type", "video/mp4");
  res.setHeader("Content-Disposition", `attachment; filename="commercial-${videoId}.mp4"`);
  res.setHeader("Cache-Control", "no-store");
  const cl = upstream.headers.get("content-length");
  if (cl) res.setHeader("Content-Length", cl);

  Readable.fromWeb(upstream.body as import("stream/web").ReadableStream).pipe(res);
});

// ── Response formatter ────────────────────────────────────────────────────────

function formatAssembly(a: typeof commercialAssembliesTable.$inferSelect) {
  return {
    id: a.id,
    videoId: a.videoId,
    outputFormat: a.outputFormat,
    status: a.status,
    videoUrl: a.videoUrl,
    durationSec: a.durationSec ? parseFloat(String(a.durationSec)) : null,
    fileSizeBytes: a.fileSizeBytes,
    errorMessage: a.errorMessage,
    options: a.options,
    startedAt: a.startedAt,
    completedAt: a.completedAt,
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
  };
}

// ── Post-processing pipeline ─────────────────────────────────────────────────
// One endpoint for every post-render enhancement (watermark logo, burned
// captions, branded end card). The recipe lives on the video, so enhancements
// accumulate in any order, re-applying replaces rather than stacks, and removing
// one rebuilds the export without it. FFmpeg only - no AI call, no quota.

router.get("/projects/:id/videos/:videoId/enhancements", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const projectId = Number(req.params.id);
  const videoId = Number(req.params.videoId);
  if (!Number.isSafeInteger(projectId) || !Number.isSafeInteger(videoId)) {
    res.status(400).json({ error: "Invalid project or video ID" });
    return;
  }
  try {
    const { state, exportAssemblyId, upToDate } = await getEnhancementState(projectId, videoId);
    const { version, recipe, variants } = await getEnhancementVariants(projectId, videoId);
    // One entry per enhancement COMBINATION ("logo", "captions", "endCard",
    // "captions+logo", ...). Each carries its own preview + download URL, so no
    // reviewer or download can ever be pointed at another combination's file.
    const resolved: Record<string, unknown> = {};
    for (const variant of variants) {
      let url = variant.storedUrl;
      if (variant.storedUrl) {
        try { url = await resolveCompletedVideoUrl(projectId, videoId, variant.storedUrl); }
        catch { /* the download route re-signs on demand */ }
      }
      resolved[variant.variantKey] = {
        variantKey: variant.variantKey,
        steps: variant.steps,
        assemblyId: variant.assemblyId,
        url,
        downloadUrl: `/api/projects/${projectId}/videos/${videoId}/assemblies/${variant.assemblyId}/download`,
        durationSec: variant.durationSec,
        fileSizeBytes: variant.fileSizeBytes,
        upToDate: variant.upToDate,
        completedAt: variant.completedAt,
      };
    }
    // Legacy single-export envelope (older callers): the newest export, if any.
    const legacy = variants.find((v) => v.assemblyId === exportAssemblyId) ?? variants[0] ?? null;
    const exportInfo = legacy && resolved[legacy.variantKey] ? resolved[legacy.variantKey] : null;
    res.json({
      version: version || state.version,
      recipe,
      upToDate,
      variants: resolved,
      export: exportInfo,
    });
  } catch (error) {
    logger.error({ projectId, videoId, error: error instanceof Error ? error.message : String(error) }, "[assemble] Read enhancement recipe failed");
    res.status(500).json({ error: "Could not read the enhancement settings" });
  }
});

router.post("/projects/:id/videos/:videoId/enhancements", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const projectId = Number(req.params.id);
  const videoId = Number(req.params.videoId);
  if (!Number.isSafeInteger(projectId) || !Number.isSafeInteger(videoId)) {
    res.status(400).json({ error: "Invalid project or video ID" });
    return;
  }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const patch: PipelinePatch = {};
  if ("logo" in body) patch.logo = body.logo === null ? null : (body.logo as PipelinePatch["logo"]);
  if ("captions" in body) patch.captions = body.captions === null ? null : (body.captions as PipelinePatch["captions"]);
  if ("endCard" in body) {
    if (body.endCard === null) patch.endCard = null;
    else if (body.endCard && typeof body.endCard === "object" && (body.endCard as { enabled?: boolean }).enabled === false) patch.endCard = null;
    else patch.endCard = body.endCard as PipelinePatch["endCard"];
  }
  if (Object.keys(patch).length === 0) {
    res.status(400).json({ error: "Nothing to apply", message: "Send at least one of logo, captions or endCard." });
    return;
  }
  try {
    // A stage apply renders ONLY the combination that stage represents: the
    // logo step produces the logo-only asset, the captions step the
    // captions-only asset. It never rewrites another stage's finished file.
    const include = Array.isArray(body.include) ? normalizeInclude(body.include) : undefined;
    const result = await applyEnhancementPatch(projectId, videoId, patch, include && include.length ? { include } : {});
    let url = result.storedUrl;
    try { url = await resolveCompletedVideoUrl(projectId, videoId, result.storedUrl); }
    catch { /* the download route still resolves it */ }
    res.json({
      ...result,
      url,
      variantKey: (result.steps ?? []).join("+"),
      processing: "ffmpeg-only" as const,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error({ projectId, videoId, patch, error: message }, "[assemble] Enhancement pipeline failed");
    const status = error instanceof PlacementRequiredError ? 422
      : /no finished render|Video not found/i.test(message) ? 409
      : /transcript|PNG logo|not attached/i.test(message) ? 422 : 502;
    res.status(status).json({ error: "Could not apply the enhancement", message });
  }
});

// ── POST /projects/:id/videos/:videoId/enhancements/export ───────────────────
// Finalize & Export: renders (or reuses) ONE requested combination of the
// saved enhancement configuration. FFmpeg only; idempotent per combination +
// configuration hash; never overwrites an existing asset of another combination.
router.post("/projects/:id/videos/:videoId/enhancements/export", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const projectId = Number(req.params.id);
  const videoId = Number(req.params.videoId);
  if (!Number.isSafeInteger(projectId) || !Number.isSafeInteger(videoId)) {
    res.status(400).json({ error: "Invalid project or video ID" });
    return;
  }
  const body = (req.body ?? {}) as { include?: unknown };
  const include = normalizeInclude(body.include) as PipelineStepName[];
  if (include.length === 0) {
    res.status(400).json({ error: "Choose at least one enhancement to export" });
    return;
  }
  try {
    const result = await composeCombination(projectId, videoId, include);
    let url = result.storedUrl;
    try { url = await resolveCompletedVideoUrl(projectId, videoId, result.storedUrl); }
    catch { /* the download route still resolves it */ }
    res.json({
      ...result,
      url,
      variantKey: include.join("+"),
      processing: "ffmpeg-only" as const,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error({ projectId, videoId, include, error: message }, "[assemble] Export combination failed");
    const status = error instanceof PlacementRequiredError ? 422
      : /no finished render|Video not found/i.test(message) ? 409 : 502;
    res.status(status).json({ error: "Could not export this combination", message });
  }
});

export default router;
