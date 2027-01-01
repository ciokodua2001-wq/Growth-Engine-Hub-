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
import { and, desc, eq } from "drizzle-orm";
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
  /**
   * Cached exports per enhancement COMBINATION, keyed by variantKey.
   *
   * Each combination (logo only, captions only, logo+captions, ...) is its own
   * asset with its own assembly row, storage object, preview URL and download
   * URL. Creating or re-rendering one combination never touches the asset of
   * another - that single shared export is exactly what used to make an end
   * card appear inside the logo and caption reviewers.
   */
  exports: Record<string, CachedVariant>;
}

export interface CachedVariant {
  assemblyId: number;
  exportHash: string;
  steps: PipelineStepName[];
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
    | { version?: number; recipe?: EnhancementRecipe; exportHash?: string | null; exportAssemblyId?: number | null; exports?: Record<string, CachedVariant> }
    | null;
  const recipe: EnhancementRecipe = {};
  if (raw?.recipe && typeof raw.recipe === "object") {
    if (raw.recipe.logo) recipe.logo = normalizeLogoStep(raw.recipe.logo) ?? undefined;
    if (raw.recipe.captions) recipe.captions = normalizeCaptionStep(raw.recipe.captions) ?? undefined;
    if (raw.recipe.endCard) recipe.endCard = normalizeEndCardStep(raw.recipe.endCard) ?? undefined;
  }
  const exports: Record<string, CachedVariant> = {};
  if (raw?.exports && typeof raw.exports === "object") {
    for (const [key, value] of Object.entries(raw.exports)) {
      const v = value as Partial<CachedVariant> | null;
      if (!v || typeof v.assemblyId !== "number" || typeof v.exportHash !== "string") continue;
      exports[key] = {
        assemblyId: v.assemblyId,
        exportHash: v.exportHash,
        steps: Array.isArray(v.steps) ? (v.steps as PipelineStepName[]) : [],
      };
    }
  }
  return {
    version: video.postEnhancementsVersion ?? raw?.version ?? 0,
    recipe,
    exportHash: typeof raw?.exportHash === "string" ? raw.exportHash : null,
    exportAssemblyId: typeof raw?.exportAssemblyId === "number" ? raw.exportAssemblyId : null,
    exports,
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
  /** Source render duration; a logo/captions-only variant keeps this length. */
  duration: number | null;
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
    duration: videosTable.duration,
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
  // A logo- or captions-only export is the same length as the render it came
  // from, so the source duration is correct until an end card (which extends
  // the file) is appended. Without this every variant row was written with
  // duration_sec = NULL and reported as 0s.
  let durationSec = Number(video.duration ?? 0) || 0;
  let mainDurationSec = durationSec;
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
    mainDurationSec = durationSec;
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

  return { storedUrl: current, steps, durationSec, mainDurationSec, fileSizeBytes, width, height, style, headline, cta, website, hasLogo };
}

/**
 * Variant = the enhancement COMBINATION an export contains ("logo",
 * "captions+logo", ...). Each variant is an independent asset.
 */
export type VariantKey = string;

/** Canonical key for a recipe: the stages it contains, in pipeline order. */
export function variantKeyFor(recipe: EnhancementRecipe): string {
  return PIPELINE_ORDER.filter((s) => Boolean(recipe[s])).join("+");
}

/** The recipe restricted to the stages a variant includes. */
export function subsetRecipe(recipe: EnhancementRecipe, include: readonly PipelineStepName[]): EnhancementRecipe {
  const out: EnhancementRecipe = {};
  for (const s of PIPELINE_ORDER) {
    if (include.includes(s) && recipe[s]) (out as Record<string, unknown>)[s] = recipe[s];
  }
  return out;
}

/** Normalise a caller-supplied combination into canonical stage names. */
export function normalizeInclude(input: unknown): PipelineStepName[] {
  if (!Array.isArray(input)) return [];
  const wanted = new Set(input.map((s) => String(s)));
  return PIPELINE_ORDER.filter((s) => wanted.has(s));
}

function assemblyOptionsFor(
  meta: { version: number },
  exportHash: string,
  variantKey: string,
  steps: PipelineStepName[],
  variantRecipe: EnhancementRecipe,
  patchMeta: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ...patchMeta,
    processing: "ffmpeg-only",
    variantKey,
    pipeline: {
      version: PIPELINE_VERSION,
      recipeVersion: meta.version,
      exportHash,
      variantKey,
      steps,
      /** The configuration THIS asset was composed from. */
      recipe: variantRecipe,
    },
  };
}

async function writeVideoState(videoId: number, state: EnhancementState): Promise<void> {
  await db.update(videosTable).set({
    postEnhancements: {
      version: state.version,
      recipe: state.recipe,
      exportHash: state.exportHash,
      exportAssemblyId: state.exportAssemblyId,
      exports: state.exports,
    },
    postEnhancementsVersion: state.version,
  }).where(eq(videosTable.id, videoId));
}

/**
 * Single-flight guard: two concurrent requests for the same combination hash
 * share one FFmpeg run instead of composing the same video twice.
 */
const inFlight = new Map<string, Promise<ComposedExport>>();

/** The untouched original render, as an export envelope (no assembly row). */
async function originalExport(
  video: VideoRow,
  projectId: number,
  version: number,
  recipe: EnhancementRecipe,
  hash: string,
): Promise<ComposedExport> {
  const pristine = await resolvePristineSource(video);
  return {
    assemblyId: 0,
    storedUrl: pristine,
    downloadUrl: pristine,
    version,
    steps: [],
    recipe,
    durationSec: 0,
    mainDurationSec: 0,
    fileSizeBytes: 0,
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

/**
 * Compose (or reuse) the export for ONE combination of enhancements.
 *
 * Never mutates another combination's asset: a matching `exportHash` is reused
 * as-is, anything else becomes a brand new assembly row with its own storage
 * object, preview URL and download URL. Nothing already rendered is deleted or
 * rewritten, so a failed attempt cannot damage a previously finished output.
 */
async function composeVariantExport(
  video: VideoRow,
  variantRecipe: EnhancementRecipe,
  state: EnhancementState,
  compose: boolean,
): Promise<ComposedExport> {
  const videoId = video.id;
  const projectId = video.projectId;
  const variantKey = variantKeyFor(variantRecipe);
  const hash = recipeHash(variantRecipe);

  if (!variantKey) return originalExport(video, projectId, state.version, variantRecipe, hash);

  // 1. Reuse an existing, complete export of exactly this combination + config.
  const existing = await findExistingExport(videoId, hash);
  if (existing) {
    const [row] = await db.select().from(commercialAssembliesTable).where(eq(commercialAssembliesTable.id, existing.id));
    if (row) {
      const merged = await rememberVariant(videoId, state, variantKey, row.id, hash, stepsOfRow(row));
      return exportFromRow(projectId, videoId, merged.version, stepsOfRow(row), variantRecipe, hash, row, true);
    }
  }

  if (!compose) throw new Error("This combination has not been rendered yet");

  // 2. One FFmpeg run per (video, combination, config) even under concurrency.
  const flightKey = `${videoId}:${hash}`;
  const pending = inFlight.get(flightKey);
  if (pending) return pending;

  const run = (async (): Promise<ComposedExport> => {
    const composed = await composeRecipe(video, variantRecipe);
    const options = assemblyOptionsFor(state, hash, variantKey, composed.steps, variantRecipe, {});
    const format = video.aspectRatio === "9:16" ? "vertical" : video.aspectRatio === "1:1" ? "square" : "landscape";
    // Always INSERT: this combination owns its own row and its own file. The
    // previous row for the same combination (older settings) is left intact so
    // a finished asset is never overwritten by a later render.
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
    const assemblyId = inserted!.id;
    await rememberVariant(videoId, state, variantKey, assemblyId, hash, composed.steps);
    return {
      assemblyId,
      storedUrl: composed.storedUrl,
      downloadUrl: `/api/projects/${projectId}/assemblies/${assemblyId}/download`,
      version: state.version,
      steps: composed.steps,
      recipe: variantRecipe,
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
  })();

  inFlight.set(flightKey, run);
  try {
    return await run;
  } finally {
    inFlight.delete(flightKey);
  }
}

/** Record which assembly currently represents `variantKey` (re-reads state so
 *  concurrent variants never clobber each other's cache entries). */
async function rememberVariant(
  videoId: number,
  fallback: EnhancementState,
  variantKey: string,
  assemblyId: number,
  hash: string,
  steps: PipelineStepName[],
): Promise<EnhancementState> {
  const [fresh] = await db.select({
    postEnhancements: videosTable.postEnhancements,
    postEnhancementsVersion: videosTable.postEnhancementsVersion,
  }).from(videosTable).where(eq(videosTable.id, videoId));
  const current = fresh ? readState(fresh) : fallback;
  if (current.exports[variantKey]?.assemblyId === assemblyId && current.exports[variantKey]?.exportHash === hash) {
    return current;
  }
  const next: EnhancementState = {
    ...current,
    exports: { ...current.exports, [variantKey]: { assemblyId, exportHash: hash, steps } },
    exportHash: hash,
    exportAssemblyId: assemblyId,
  };
  await writeVideoState(videoId, next);
  return next;
}

/**
 * Save the user's enhancement configuration and render ONLY the combination
 * that was asked for. Applying the logo renders the logo-only asset; it never
 * rewrites the captions or end-card asset, and it never touches the original.
 */
export async function applyEnhancementPatch(
  projectId: number,
  videoId: number,
  patch: PipelinePatch,
  opts: { include?: PipelineStepName[] } = {},
): Promise<ComposedExport> {
  const video = await loadVideo(projectId, videoId);
  const state = readState(video);
  const recipe = mergeRecipe(state.recipe, patch);
  const nextVersion = state.version + 1;

  // Which combination to render: explicit, else exactly the stages patched,
  // else (nothing stage-specific requested) the full saved recipe.
  const patchedStages = PIPELINE_ORDER.filter(
    (s) => (patch as Record<string, unknown>)[s] !== undefined && Boolean(recipe[s]),
  );
  const include = opts.include ?? (patchedStages.length
    ? patchedStages
    : PIPELINE_ORDER.filter((s) => Boolean(recipe[s])));
  const variantRecipe = subsetRecipe(recipe, include);

  // Persist the customer's configuration first: a crash mid-encode must leave
  // their intent recorded, and a failed compose must never lose their settings.
  const nextState: EnhancementState = {
    version: nextVersion,
    recipe,
    exportHash: state.exportHash,
    exportAssemblyId: state.exportAssemblyId,
    exports: state.exports,
  };
  await writeVideoState(videoId, nextState);

  try {
    return await composeVariantExport(video, variantRecipe, nextState, true);
  } catch (error) {
    // The configuration stays saved; the previously rendered assets are intact.
    throw error;
  }
}

/** Render (or reuse) an arbitrary combination of the saved configuration -
 *  the Finalize & Export section's eight combinations. */
export async function composeCombination(
  projectId: number,
  videoId: number,
  include: PipelineStepName[],
): Promise<ComposedExport> {
  const video = await loadVideo(projectId, videoId);
  const state = readState(video);
  const wanted = normalizeInclude(include);
  if (wanted.length === 0) throw new Error("Choose at least one enhancement to include");
  const variantRecipe = subsetRecipe(state.recipe, wanted);
  const missing = wanted.filter((s) => !variantRecipe[s]);
  if (missing.length > 0) {
    const label: Record<string, string> = { logo: "logo", captions: "captions", endCard: "branded end card" };
    throw new PlacementRequiredError(
      `Apply your ${missing.map((m) => label[m] ?? m).join(" and ")} first, then export this combination.`,
    );
  }
  return composeVariantExport(video, variantRecipe, state, true);
}


function stepsOfRow(row: Record<string, unknown> | null | undefined): PipelineStepName[] {
  const opts = (row?.options ?? {}) as { pipeline?: { steps?: PipelineStepName[] } };
  return Array.isArray(opts.pipeline?.steps) ? opts.pipeline!.steps! : [];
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
    downloadUrl: `/api/projects/${projectId}/videos/${videoId}/assemblies/${row.id}/download`,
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


export interface EnhancementVariant {
  /** e.g. "logo", "captions", "captions+logo+endCard" */
  variantKey: string;
  steps: PipelineStepName[];
  assemblyId: number;
  storedUrl: string;
  durationSec: number;
  fileSizeBytes: number;
  /** True when this asset was composed from the CURRENT saved configuration. */
  upToDate: boolean;
  completedAt: string | null;
}

/**
 * Every enhancement combination that has a finished asset for this video.
 * Used by the studio so each stage reviewer (and each of the eight export
 * combinations) always points at ITS OWN file instead of one shared export.
 */
export async function getEnhancementVariants(projectId: number, videoId: number): Promise<{
  version: number;
  recipe: EnhancementRecipe;
  variants: EnhancementVariant[];
}> {
  const video = await loadVideo(projectId, videoId);
  const state = readState(video);
  const rows = await db.select({
    id: commercialAssembliesTable.id,
    status: commercialAssembliesTable.status,
    videoUrl: commercialAssembliesTable.videoUrl,
    durationSec: commercialAssembliesTable.durationSec,
    fileSizeBytes: commercialAssembliesTable.fileSizeBytes,
    completedAt: commercialAssembliesTable.completedAt,
    options: commercialAssembliesTable.options,
  }).from(commercialAssembliesTable)
    .where(and(eq(commercialAssembliesTable.videoId, videoId), eq(commercialAssembliesTable.status, "complete")))
    .orderBy(desc(commercialAssembliesTable.id));

  const seen = new Set<string>();
  const variants: EnhancementVariant[] = [];
  for (const row of rows) {
    const pipe = ((row.options ?? {}) as { pipeline?: { steps?: PipelineStepName[]; variantKey?: string; exportHash?: string } }).pipeline;
    if (!pipe || !Array.isArray(pipe.steps) || pipe.steps.length === 0) continue;
    const steps = normalizeInclude(pipe.steps);
    const variantKey = pipe.variantKey ?? steps.join("+");
    if (seen.has(variantKey)) continue;
    seen.add(variantKey);
    const subset = subsetRecipe(state.recipe, steps);
    const upToDate = Boolean(pipe.exportHash) && recipeHash(subset) === pipe.exportHash;
    variants.push({
      variantKey,
      steps,
      assemblyId: row.id,
      storedUrl: row.videoUrl ?? "",
      durationSec: Number(row.durationSec ?? 0),
      fileSizeBytes: row.fileSizeBytes ?? 0,
      upToDate,
      completedAt: row.completedAt ? new Date(row.completedAt).toISOString() : null,
    });
  }
  return { version: state.version, recipe: state.recipe, variants };
}

export function aspectForVideo(video: { aspectRatio?: string | null; width?: number | null; height?: number | null }): string {
  if (video.aspectRatio) return video.aspectRatio;
  if (video.width && video.height) return aspectRatioForDims({ width: video.width, height: video.height });
  return "16:9";
}