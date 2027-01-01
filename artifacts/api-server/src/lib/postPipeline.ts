/**
 * Post-processing pipeline for a finished commercial.
 *
 * The regression this exists to kill: applying a branded end card used to
 * start from the untouched render, so a previously applied watermark logo, or
 * burned captions, silently disappeared from the downloadable MP4. The same
 * thing happened in reverse when captions were applied after a logo.
 *
 * The fix is a single, versioned recipe persisted on the video
 * (`videos.post_enhancements`) plus one composer that always rebuilds the
 * export from the pristine render in a fixed order:
 *
 *     pristine render -> captions -> watermark logo -> branded end card
 *
 * Consequences that the product needs and that fall out of this design:
 *   - Order-independent: applying logo, captions or the end card in any order
 *     yields the same recipe and therefore the same file.
 *   - Idempotent: re-applying replaces the step's options instead of stacking a
 *     second overlay or a second end card.
 *   - Nothing is destructive: removing a step recomposes without it, because
 *     the pristine render is never overwritten.
 *   - FFmpeg only: no AI provider call, no wallet reservation, no generation
 *     quota, on any path through this module.
 */
import { createHash } from "crypto";
import { db } from "@workspace/db";
import { videosTable, assetsTable, commercialAssembliesTable } from "@workspace/db";
import { and, eq } from "drizzle-orm";
import {
  compositeLogoOnVideo,
  compositeCaptionsOnVideo,
  type CaptionPreset,
} from "./ffmpegAssembler.js";
import { appendEndCardToVideoDetailed, endCardSeed, resolveEndCardFreeSource } from "./endCardVideo.js";
import { resolveLogoFreeSource } from "./logoSource.js";
import { normalizeEndCardOptions, aspectRatioForDims } from "./endCard.js";
import {
  fetchStoredObject,
  hasPngTransparency,
  resolveCompletedVideoUrl,
} from "./mediaSource.js";

/** Bump when the composer changes in a way that makes older exports stale. */
export const PIPELINE_VERSION = 1;

export interface LogoStepOptions {
  assetId: number;
  x: number;
  y: number;
  /** Fraction of the frame width the logo occupies. */
  scale: number;
}

export interface CaptionStepOptions {
  preset: CaptionPreset;
  x: number;
  y: number;
  scale: number;
}

export interface EndCardStepOptions {
  durationSec: number;
  style: string | null;
  headline: string | null;
  cta: string | null;
  website: string | null;
  /** Independent end-card logo size multiplier (1 = design default). */
  logoScale: number;
}

export interface EnhancementRecipe {
  logo?: LogoStepOptions;
  captions?: CaptionStepOptions;
  endCard?: EndCardStepOptions;
}

export interface EnhancementState {
  version: number;
  recipe: EnhancementRecipe;
  /** Option hash of the export that currently matches `recipe`, if any. */
  exportHash: string | null;
  exportAssemblyId: number | null;
}

export interface PipelinePatch {
  logo?: Partial<LogoStepOptions> | null;
  captions?: Partial<CaptionStepOptions> | null;
  endCard?: Partial<EndCardStepOptions> | null;
}

const CAPTION_PRESETS: CaptionPreset[] = [
  "clean", "boldPop", "karaoke", "neonGlow", "cinematic", "gradientChip", "retroVHS", "socialBubble",
];

/** Canonical execution order. Changing this changes every export. */
export const PIPELINE_ORDER = ["captions", "logo", "endCard"] as const;
export type PipelineStepName = (typeof PIPELINE_ORDER)[number];

const clampNum = (v: unknown, min: number, max: number, fallback: number): number =>
  typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;

const num = (v: unknown, fallback: number): number =>
  typeof v === "number" && Number.isFinite(v) ? v : fallback;

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/**
 * The customer's placement was not supplied. Placement is the user's decision -
 * the pipeline must never invent coordinates and burn a logo or captions into
 * a spot nobody chose.
 */
export class PlacementRequiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlacementRequiredError";
  }
}

const placed = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function normalizeLogoStep(
  input: Partial<LogoStepOptions> | null | undefined,
  base?: LogoStepOptions,
  strict = false,
): LogoStepOptions | null {
  if (input === null) return null;
  const assetId = Number.isSafeInteger(input?.assetId) ? Number(input!.assetId) : base?.assetId;
  if (!assetId || assetId <= 0) return base ?? null;
  // A patch adding a logo needs the user's own position and size. Re-applying
  // settings to a logo that is already placed keeps the placement they chose.
  if (strict && !base && !(placed(input?.x) && placed(input?.y) && placed(input?.scale))) {
    throw new PlacementRequiredError(
      "Place the logo first - choose its horizontal position, vertical position and size, then apply it.",
    );
  }
  return {
    assetId,
    x: clampNum(input?.x, 0, 1, base?.x ?? input?.x ?? 0),
    y: clampNum(input?.y, 0, 1, base?.y ?? input?.y ?? 0),
    scale: clampNum(input?.scale, 0.02, 1, base?.scale ?? input?.scale ?? 0.2),
  };
}

function normalizeCaptionStep(
  input: Partial<CaptionStepOptions> | null | undefined,
  base?: CaptionStepOptions,
  strict = false,
): CaptionStepOptions | null {
  if (input === null) return null;
  if (!input && !base) return null;
  const requested = String(input?.preset ?? "");
  if (strict && !base && !requested) {
    throw new PlacementRequiredError("Choose a caption style and position before applying captions.");
  }
  const preset: CaptionPreset = (CAPTION_PRESETS as string[]).includes(requested)
    ? (requested as CaptionPreset)
    : base?.preset ?? "clean";
  if (strict && !base && !(placed(input?.x) && placed(input?.y) && placed(input?.scale))) {
    throw new PlacementRequiredError(
      "Place the captions first - choose their horizontal position, vertical position and size, then apply them.",
    );
  }
  return {
    preset,
    x: clampNum(input?.x, 0, 1, base?.x ?? input?.x ?? 0.5),
    y: clampNum(input?.y, 0, 1, base?.y ?? input?.y ?? 0.85),
    scale: clampNum(input?.scale, 0.25, 3, base?.scale ?? input?.scale ?? 1),
  };
}

function normalizeEndCardStep(input: Partial<EndCardStepOptions> | null | undefined, base?: EndCardStepOptions): EndCardStepOptions | null {
  if (input === null) return null;
  if (!input && !base) return null;
  return {
    durationSec: num(input?.durationSec, base?.durationSec ?? 3),
    style: str(input?.style) ?? base?.style ?? null,
    headline: str(input?.headline) ?? base?.headline ?? null,
    cta: str(input?.cta) ?? base?.cta ?? null,
    website: str(input?.website) ?? base?.website ?? null,
    logoScale: clampNum(input?.logoScale, 0.5, 2.5, base?.logoScale ?? 1),
  };
}

/** Apply a partial recipe patch (user intent) on top of a stored recipe. */
export function mergeRecipe(base: EnhancementRecipe, patch: PipelinePatch): EnhancementRecipe {
  const next: EnhancementRecipe = { ...base };
  if ("logo" in patch) {
    const logo = normalizeLogoStep(patch.logo ?? null, base.logo, true);
    if (logo) next.logo = logo; else delete next.logo;
  }
  if ("captions" in patch) {
    const captions = normalizeCaptionStep(patch.captions ?? null, base.captions, true);
    if (captions) next.captions = captions; else delete next.captions;
  }
  if ("endCard" in patch) {
    const endCard = normalizeEndCardStep(patch.endCard ?? null, base.endCard);
    if (endCard) next.endCard = endCard; else delete next.endCard;
  }
  return next;
}

/**
 * Options fingerprint. Two exports with the same hash contain exactly the same
 * enhancements at the same settings, so the pipeline can serve the existing
 * file instead of re-encoding.
 */
export function recipeHash(recipe: EnhancementRecipe): string {
  const canonical = JSON.stringify({
    v: PIPELINE_VERSION,
    logo: recipe.logo ?? null,
    captions: recipe.captions ?? null,
    endCard: recipe.endCard ?? null,
  });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 32);
}

export function readState(video: { postEnhancements?: unknown; postEnhancementsVersion?: number | null }): EnhancementState {
  const raw = (video.postEnhancements ?? null) as
    | { version?: number; recipe?: EnhancementRecipe; exportHash?: string | null; exportAssemblyId?: number | null }
    | null;
  const recipe: EnhancementRecipe = {};
  if (raw?.recipe && typeof raw.recipe === "object") {
    if (raw.recipe.logo) recipe.logo = normalizeLogoStep(raw.recipe.logo) ?? undefined;
    if (raw.recipe.captions) recipe.captions = normalizeCaptionStep(raw.recipe.captions) ?? undefined;
    if (raw.recipe.endCard) recipe.endCard = normalizeEndCardStep(raw.recipe.endCard) ?? undefined;
  }
  return {
    version: video.postEnhancementsVersion ?? raw?.version ?? 0,
    recipe,
    exportHash: typeof raw?.exportHash === "string" ? raw.exportHash : null,
    exportAssemblyId: typeof raw?.exportAssemblyId === "number" ? raw.exportAssemblyId : null,
  };
}

export interface ComposedExport {
  assemblyId: number;
  /** Stored reference (bucket ref or signed URL) - may need re-signing to fetch. */
  storedUrl: string;
  downloadUrl: string;
  version: number;
  steps: PipelineStepName[];
  recipe: EnhancementRecipe;
  durationSec: number;
  mainDurationSec: number;
  fileSizeBytes: number;
  width: number | null;
  height: number | null;
  style: string | null;
  headline: string | null;
  cta: string | null;
  website: string | null;
  hasLogo: boolean;
  reused: boolean;
  processing: "ffmpeg-only";
  exportHash: string;
}

/** Load a project logo asset as a validated transparent PNG. */
export async function loadLogoAsset(projectId: number, assetId: number): Promise<Buffer> {
  const [asset] = await db.select().from(assetsTable)
    .where(and(eq(assetsTable.id, assetId), eq(assetsTable.projectId, projectId)));
  if (!asset?.url || asset.mimeType?.toLowerCase() !== "image/png") {
    throw new Error("Choose a PNG logo attached to this project");
  }
  const png = await fetchStoredObject(asset.url, "Logo asset");
  const isPng = png.length >= 26 && png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (!isPng || png.length > 10 * 1024 * 1024 || !hasPngTransparency(png)) {
    throw new Error("Choose a transparent PNG logo");
  }
  return png;
}

/**
 * Locate the pristine render: no burned logo, no captions, no end card.
 * Every compose starts here, which is what makes the pipeline reversible and
 * prevents duplicate overlays.
 */
async function resolvePristineSource(video: {
  id: number;
  videoUrl: string | null;
}): Promise<string> {
  // A render that already ends with a card is never a valid base.
  const endCardFree = await resolveEndCardFreeSource(video.id, [video.videoUrl]);
  const base = endCardFree.pristine ? endCardFree.url : (video.videoUrl ?? null);
  const source = await resolveLogoFreeSource(video.id, [base]);
  const pristine = source.pristine ? source.url : base;
  if (!pristine) throw new Error("This video has no finished render to enhance yet");
  return pristine;
}

interface VideoRow {
  id: number;
  projectId: number;
  title: string | null;
  videoUrl: string | null;
  aspectRatio: string | null;
  dialogueTranscript: unknown;
  transcriptStatus: string | null;
  cinematicPlan: string | null;
  postEnhancements: unknown;
  postEnhancementsVersion: number | null;
}

async function loadVideo(projectId: number, videoId: number): Promise<VideoRow> {
  const [video] = await db.select({
    id: videosTable.id,
    projectId: videosTable.projectId,
    title: videosTable.title,
    videoUrl: videosTable.videoUrl,
    aspectRatio: videosTable.aspectRatio,
    dialogueTranscript: videosTable.dialogueTranscript,
    transcriptStatus: videosTable.transcriptStatus,
    cinematicPlan: videosTable.cinematicPlan,
    postEnhancements: videosTable.postEnhancements,
    postEnhancementsVersion: videosTable.postEnhancementsVersion,
  }).from(videosTable).where(and(eq(videosTable.id, videoId), eq(videosTable.projectId, projectId)));
  if (!video) throw new Error("Video not found");
  return video;
}

/**
 * Compose the export for a recipe: pristine render, then each requested step in
 * canonical order. Returns the stored reference of the final file.
 */
async function composeRecipe(
  video: VideoRow,
  recipe: EnhancementRecipe,
): Promise<{
  storedUrl: string;
  steps: PipelineStepName[];
  durationSec: number;
  mainDurationSec: number;
  fileSizeBytes: number;
  width: number | null;
  height: number | null;
  style: string | null;
  headline: string | null;
  cta: string | null;
  website: string | null;
  hasLogo: boolean;
}> {
  let current = await resolvePristineSource(video);
  const steps: PipelineStepName[] = [];
  let fileSizeBytes = 0;
  let durationSec = 0;
  let width: number | null = null;
  let height: number | null = null;
  let style: string | null = null;
  let headline: string | null = null;
  let cta: string | null = null;
  let website: string | null = null;
  let hasLogo = false;

  const fetchable = async (stored: string): Promise<string> =>
    stored.startsWith("grok-object://") || stored.startsWith("http")
      ? resolveCompletedVideoUrl(video.projectId, video.id, stored)
      : stored;

  if (recipe.captions) {
    const transcript = Array.isArray(video.dialogueTranscript) ? video.dialogueTranscript : null;
    if (!transcript || transcript.length === 0) throw new Error("Captions require a reviewed transcript");
    const burned = await compositeCaptionsOnVideo(await fetchable(current), transcript as never, {
      projectId: video.projectId,
      videoId: video.id,
      preset: recipe.captions.preset,
      x: recipe.captions.x,
      y: recipe.captions.y,
      scale: recipe.captions.scale,
    });
    current = burned.url;
    fileSizeBytes = burned.bytes;
    steps.push("captions");
  }

  if (recipe.logo) {
    const logo = await loadLogoAsset(video.projectId, recipe.logo.assetId);
    const burned = await compositeLogoOnVideo(await fetchable(current), logo, {
      projectId: video.projectId,
      videoId: video.id,
      x: recipe.logo.x,
      y: recipe.logo.y,
      scale: recipe.logo.scale,
    });
    current = burned.url;
    fileSizeBytes = burned.bytes;
    steps.push("logo");
  }

  if (recipe.endCard) {
    const options = normalizeEndCardOptions({
      enabled: true,
      ...(recipe.endCard.headline ? { headline: recipe.endCard.headline } : {}),
      ...(recipe.endCard.cta ? { cta: recipe.endCard.cta } : {}),
      ...(recipe.endCard.website ? { website: recipe.endCard.website } : {}),
      ...(recipe.endCard.style ? { style: recipe.endCard.style } : {}),
      durationSec: recipe.endCard.durationSec,
      logoScale: recipe.endCard.logoScale,
    });
    const aspect = video.aspectRatio ?? "16:9";
    const result = await appendEndCardToVideoDetailed({
      videoUrl: await fetchable(current),
      projectId: video.projectId,
      videoId: video.id,
      provider: "grok",
      options,
      seed: endCardSeed(video.projectId, aspect),
    });
    if (!result) throw new Error("The branded end card could not be produced");
    current = result.ref;
    fileSizeBytes = result.bytes;
    durationSec = result.totalDurationSec;
    width = result.width;
    height = result.height;
    style = result.style;
    headline = result.headline;
    cta = result.cta;
    website = result.website;
    hasLogo = result.hasLogo;
    steps.push("endCard");
  }

  if (steps.length === 0) throw new Error("No enhancements requested");

  return { storedUrl: current, steps, durationSec, mainDurationSec: 0, fileSizeBytes, width, height, style, headline, cta, website, hasLogo };
}

function assemblyOptionsFor(
  state: EnhancementState,
  exportHash: string,
  steps: PipelineStepName[],
  patchMeta: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ...patchMeta,
    processing: "ffmpeg-only",
    pipeline: {
      version: PIPELINE_VERSION,
      recipeVersion: state.version,
      exportHash,
      steps,
      recipe: state.recipe,
    },
  };
}

/**
 * Patch the video's enhancement recipe and (re)compose the export.
 *
 * The recipe is persisted BEFORE composing so that a crash mid-encode leaves
 * the user's intent recorded; the returned exportHash only claims an export
 * once the file actually exists.
 */
export async function applyEnhancementPatch(
  projectId: number,
  videoId: number,
  patch: PipelinePatch,
): Promise<ComposedExport> {
  const video = await loadVideo(projectId, videoId);
  const state = readState(video);
  const recipe = mergeRecipe(state.recipe, patch);
  const nextVersion = state.version + 1;
  const hash = recipeHash(recipe);
  const hasSteps = Boolean(recipe.logo || recipe.captions || recipe.endCard);

  if (!hasSteps) {
    // Every enhancement removed: the pristine render is the export again.
    await db.update(videosTable).set({
      postEnhancements: { version: nextVersion, recipe: {}, exportHash: null, exportAssemblyId: null },
      postEnhancementsVersion: nextVersion,
    }).where(eq(videosTable.id, videoId));
    const pristine = await resolvePristineSource(video);
    const [row] = await db.select({
      id: commercialAssembliesTable.id,
      durationSec: commercialAssembliesTable.durationSec,
      fileSizeBytes: commercialAssembliesTable.fileSizeBytes,
    }).from(commercialAssembliesTable)
      .where(and(eq(commercialAssembliesTable.videoId, videoId), eq(commercialAssembliesTable.status, "complete")))
      .limit(1);
    return {
      assemblyId: row?.id ?? 0,
      storedUrl: pristine,
      downloadUrl: row?.id ? `/api/projects/${projectId}/assemblies/${row.id}/download` : pristine,
      version: nextVersion,
      steps: [],
      recipe: {},
      durationSec: Number(row?.durationSec ?? 0),
      mainDurationSec: Number(row?.durationSec ?? 0),
      fileSizeBytes: row?.fileSizeBytes ?? 0,
      width: null,
      height: null,
      style: null,
      headline: null,
      cta: null,
      website: null,
      hasLogo: false,
      reused: true,
      processing: "ffmpeg-only",
      exportHash: hash,
    };
  }

  // Reuse the existing export when the recipe resolves to the same composition.
  const existing = await findExistingExport(videoId, hash);
  if (existing) {
    await db.update(videosTable).set({
      postEnhancements: { version: nextVersion, recipe, exportHash: hash, exportAssemblyId: existing.id },
      postEnhancementsVersion: nextVersion,
    }).where(eq(videosTable.id, videoId));
    const [row] = await db.select().from(commercialAssembliesTable).where(eq(commercialAssembliesTable.id, existing.id));
    return exportFromRow(projectId, videoId, nextVersion, stepsOfRow(row), recipe, hash, row!, true);
  }

  // Record intent first, then compose, then claim the export.
  const nextState: EnhancementState = { version: nextVersion, recipe, exportHash: null, exportAssemblyId: null };
  await db.update(videosTable).set({
    postEnhancements: { version: nextVersion, recipe, exportHash: null, exportAssemblyId: null },
    postEnhancementsVersion: nextVersion,
  }).where(eq(videosTable.id, videoId));

  const composed = await composeRecipe(video, recipe);
  const options = assemblyOptionsFor(nextState, hash, composed.steps, {});

  // One live pipeline export per video: update it in place rather than piling
  // up rows (and so the studio player and download always point at the latest).
  const [previous] = await db.select({ id: commercialAssembliesTable.id, options: commercialAssembliesTable.options })
    .from(commercialAssembliesTable)
    .where(and(eq(commercialAssembliesTable.videoId, videoId), eq(commercialAssembliesTable.status, "complete")));
  const pipelineRowId = await findPipelineRowId(videoId);

  let assemblyId: number;
  if (pipelineRowId) {
    await db.update(commercialAssembliesTable).set({
      videoUrl: composed.storedUrl,
      durationSec: composed.durationSec ? composed.durationSec.toFixed(2) : null,
      fileSizeBytes: composed.fileSizeBytes,
      options,
      completedAt: new Date(),
    }).where(eq(commercialAssembliesTable.id, pipelineRowId));
    assemblyId = pipelineRowId;
  } else {
    const format = video.aspectRatio === "9:16" ? "vertical" : video.aspectRatio === "1:1" ? "square" : "landscape";
    const [inserted] = await db.insert(commercialAssembliesTable).values({
      videoId,
      outputFormat: format,
      status: "complete",
      videoUrl: composed.storedUrl,
      durationSec: composed.durationSec ? composed.durationSec.toFixed(2) : null,
      fileSizeBytes: composed.fileSizeBytes,
      options,
      completedAt: new Date(),
    }).returning({ id: commercialAssembliesTable.id });
    assemblyId = inserted!.id;
  }

  await db.update(videosTable).set({
    postEnhancements: { version: nextVersion, recipe, exportHash: hash, exportAssemblyId: assemblyId },
    postEnhancementsVersion: nextVersion,
  }).where(eq(videosTable.id, videoId));

  return {
    assemblyId,
    storedUrl: composed.storedUrl,
    downloadUrl: `/api/projects/${projectId}/assemblies/${assemblyId}/download`,
    version: nextVersion,
    steps: composed.steps,
    recipe,
    durationSec: composed.durationSec,
    mainDurationSec: composed.mainDurationSec,
    fileSizeBytes: composed.fileSizeBytes,
    width: composed.width,
    height: composed.height,
    style: composed.style,
    headline: composed.headline,
    cta: composed.cta,
    website: composed.website,
    hasLogo: composed.hasLogo,
    reused: false,
    processing: "ffmpeg-only",
    exportHash: hash,
  };
}

function stepsOfRow(row: Record<string, unknown> | null | undefined): PipelineStepName[] {
  const opts = (row?.options ?? {}) as { pipeline?: { steps?: PipelineStepName[] } };
  return Array.isArray(opts.pipeline?.steps) ? opts.pipeline!.steps! : [];
}

async function findPipelineRowId(videoId: number): Promise<number | null> {
  const rows = await db.select({
    id: commercialAssembliesTable.id,
    options: commercialAssembliesTable.options,
  }).from(commercialAssembliesTable).where(eq(commercialAssembliesTable.videoId, videoId));
  const match = rows.find((r) => Boolean(((r.options ?? {}) as { pipeline?: unknown }).pipeline));
  return match?.id ?? null;
}

async function findExistingExport(videoId: number, hash: string): Promise<{ id: number } | null> {
  const rows = await db.select({
    id: commercialAssembliesTable.id,
    status: commercialAssembliesTable.status,
    options: commercialAssembliesTable.options,
  }).from(commercialAssembliesTable).where(eq(commercialAssembliesTable.videoId, videoId));
  const match = rows.find((r) => {
    if (r.status !== "complete") return false;
    const p = ((r.options ?? {}) as { pipeline?: { exportHash?: string } }).pipeline;
    return p?.exportHash === hash;
  });
  return match ? { id: match.id } : null;
}

function exportFromRow(
  projectId: number,
  videoId: number,
  version: number,
  steps: PipelineStepName[],
  recipe: EnhancementRecipe,
  hash: string,
  row: typeof commercialAssembliesTable.$inferSelect,
  reused: boolean,
): ComposedExport {
  const card = recipe.endCard ?? null;
  return {
    assemblyId: row.id,
    storedUrl: row.videoUrl ?? "",
    downloadUrl: `/api/projects/${projectId}/assemblies/${row.id}/download`,
    version,
    steps,
    recipe,
    durationSec: Number(row.durationSec ?? 0),
    mainDurationSec: row.durationSec && card ? Math.max(0, Number(row.durationSec) - card.durationSec) : Number(row.durationSec ?? 0),
    fileSizeBytes: row.fileSizeBytes ?? 0,
    width: null,
    height: null,
    style: card?.style ?? null,
    headline: card?.headline ?? null,
    cta: card?.cta ?? null,
    website: card?.website ?? null,
    hasLogo: false,
    reused,
    processing: "ffmpeg-only",
    exportHash: hash,
  };
}

/** Read the persisted recipe + which export (if any) currently matches it. */
export async function getEnhancementState(projectId: number, videoId: number): Promise<{
  state: EnhancementState;
  exportAssemblyId: number | null;
  upToDate: boolean;
}> {
  const video = await loadVideo(projectId, videoId);
  const state = readState(video);
  const hash = recipeHash(state.recipe);
  const hasSteps = Boolean(state.recipe.logo || state.recipe.captions || state.recipe.endCard);
  if (!hasSteps) return { state, exportAssemblyId: null, upToDate: true };
  const upToDate = state.exportHash === hash && state.exportAssemblyId != null;
  return { state, exportAssemblyId: state.exportAssemblyId, upToDate };
}

export function aspectForVideo(video: { aspectRatio?: string | null; width?: number | null; height?: number | null }): string {
  if (video.aspectRatio) return video.aspectRatio;
  if (video.width && video.height) return aspectRatioForDims({ width: video.width, height: video.height });
  return "16:9";
}