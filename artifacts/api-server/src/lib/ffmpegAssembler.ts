/**
 * FFmpeg Commercial Assembly Pipeline
 *
 * Takes completed Kling scene videos from SceneManager and assembles them into
 * a polished, web-optimised MP4 commercial with:
 *   - Frame-rate & resolution normalisation (30fps, yuv420p)
 *   - xfade transitions between scenes
 *   - Brand logo overlay (PNG, corner-positioned)
 *   - ASS scene-name captions timed to the output timeline
 *   - Background music (ducked under narration)
 *   - Optional narration audio sync
 *   - Multi-format output: landscape (16:9), square (1:1), vertical (9:16)
 *   - Web optimisation: H.264 (superfast, no B-frames - CPU-light for the
 *     small render box), CRF 22 with a duration-scaled bitrate ceiling
 *     targeting a fixed ~32MB total output regardless of length, `+faststart`
 */

import { spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { fileURLToPath } from "url";

// Bundled royalty-free ambient background track (CC0, generated via FFmpeg synthesis).
// Resolved relative to the compiled bundle so it works in both dev and production.
const DEFAULT_MUSIC_FILE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../assets/music/ambient-corporate.mp3",
);

import { db } from "@workspace/db";
import {
  commercialAssembliesTable,
  klingSceneJobsTable,
  projectsTable,
  videosTable,
} from "@workspace/db";
import { eq, and } from "drizzle-orm";
import pino from "pino";
import { objectStorageClient, signObjectURL } from "./objectStorage.js";
import { prepareScript } from "./googleNarrator.js";
import { transcriptToCaptionEntries, captionMaxCharsPerLine, captionMaxWidthRatio, clampCaptionX, clampCaptionY, type TranscriptSegment } from "./dialogue.js";
import {
  normalizeEndCardOptions,
  resolveEndCardRender,
  END_CARD_FADE_SEC,
  type EndCardOptions,
} from "./endCard.js";
import { renderEndCardClip } from "./endCardVideo.js";
import { resolveProjectLogoUrl } from "./reportLogo.js";

const FFMPEG_BIN = "ffmpeg";
const logger = pino({ name: "ffmpegAssembler" });

// Kling generates 5-second clips; trim them so the assembled commercial hits exactly this target.
const TARGET_OUTPUT_DURATION_SEC = 15;

// ── Output format dimensions ──────────────────────────────────────────────────

export type OutputFormat = "landscape" | "square" | "vertical";
export type TransitionType =
  | "fade"
  | "dissolve"
  | "wipeleft"
  | "wiperight"
  | "slideup"
  | "slidedown";

/**
 * Curated caption style catalogue. "karaoke" is the flagship animated style -
 * the currently-spoken word is highlighted in sequence (TikTok/Reels-style
 * word-by-word sweep); every other preset is a static look applied to whole
 * caption lines.
 */
export type CaptionPreset =
  | "clean"
  | "boldPop"
  | "karaoke"
  | "neonGlow"
  | "cinematic"
  | "gradientChip"
  | "retroVHS"
  | "socialBubble";

const FORMAT_DIMS: Record<OutputFormat, { width: number; height: number }> = {
  landscape: { width: 1920, height: 1080 },
  square:    { width: 1080, height: 1080 },
  vertical:  { width: 1080, height: 1920 },
};

// ── Assembly options ──────────────────────────────────────────────────────────

export interface AssemblyOptions {
  /** Formats to produce (default: ["landscape"]). */
  outputFormats?: OutputFormat[];
  /** Transition type between scenes (default: "fade"). */
  transitionType?: TransitionType;
  /** Transition duration in seconds (default: 0.5). */
  transitionDuration?: number;
  /** Signed URL for a brand logo PNG with transparency. */
  logoUrl?: string;
  /** Logo corner position (default: "br" = bottom-right). */
  logoPosition?: "br" | "bl" | "tr" | "tl";
  /** Logo opacity 0-1 (default: 0.85). */
  logoOpacity?: number;
  /** Signed URL for background music audio (MP3/AAC) - mixed at low volume under clip audio. */
  backgroundMusicUrl?: string;
  /**
   * Burn captions into the video pixels (default: false).
   * When false (default) the assembler produces a clean MP4; captions are
   * rendered as a browser overlay in the UI and never baked into the file.
   * Set to true only for explicit "Export with captions" renders.
   */
  captionsEnabled?: boolean;
  /** Caption visual style preset (only used when captionsEnabled=true). */
  captionPreset?: CaptionPreset;
  /**
   * Normalized horizontal center of the caption block, 0 (left edge) - 1
   * (right edge). Default 0.5 (centered). Only used when captionsEnabled=true.
   */
  captionX?: number;
  /**
   * Normalized vertical center of the caption block, 0 (top edge) - 1
   * (bottom edge). Default 0.85 (near the bottom, matching the old "bottom"
   * preset). Only used when captionsEnabled=true.
   */
  captionY?: number;
  /**
   * Font/box scale multiplier the client picked while dragging the resize
   * handle. Clamped to [0.5, 2.0]. Default 1.0. Only used when captionsEnabled=true.
   */
  captionScale?: number;
  /**
   * Automatic branded end card appended after the last scene (default ON).
   * Copy is derived from the project's business intelligence and branding;
   * customers may override headline/cta/website, change the duration, or set
   * enabled=false to produce a commercial without an end card.
   */
  endCard?: EndCardOptions;
}

// ── CommercialAssembler ───────────────────────────────────────────────────────

export class CommercialAssembler {
  /**
   * Assembles completed scene videos into one or more final MP4 files.
   * Each requested output format gets its own assembly row in the DB.
   * All formats run sequentially (one FFmpeg process at a time) to avoid
   * exhausting disk / CPU on the host.
   *
   * @param videoId   The video whose scenes to assemble
   * @param assemblyIds  Pre-created assembly row IDs (one per output format)
   * @param options   Assembly configuration
   */
  async assemble(
    videoId: number,
    assemblyIds: number[],
    outputFormats: OutputFormat[],
    options: AssemblyOptions,
  ): Promise<void> {
    // GLOBAL HARD TIMEOUT - prevents the job from running forever
    const GLOBAL_TIMEOUT = 12 * 60 * 1000;
    const run = () => this._doAssemble(videoId, assemblyIds, outputFormats, options);
    const timeout = new Promise<void>((_, rej) => setTimeout(() => rej(new Error("Global assembly timeout")), GLOBAL_TIMEOUT));
    return Promise.race([run(), timeout]);
  }

  private async _doAssemble(
    videoId: number,
    assemblyIds: number[],
    outputFormats: OutputFormat[],
    options: AssemblyOptions,
  ): Promise<void> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "assembly-"));
    logger.info({ videoId, tmpDir, outputFormats }, "[Assembler] Starting assembly pipeline");

    try {
      // Added explicit early return guard to prevent silent stalls on incomplete scenes
      // ── 1. Load & validate completed scenes ───────────────────────────────
      const scenes = await db
        .select()
        .from(klingSceneJobsTable)
        .where(eq(klingSceneJobsTable.videoId, videoId))
        .orderBy(klingSceneJobsTable.sceneIndex);

      if (scenes.length === 0) throw new Error("No scene records found for this video");

      const incomplete = scenes.filter(s => s.status !== "succeed");
      if (incomplete.length > 0) {
        throw new Error(
          `${incomplete.length} scene(s) not yet complete: ` +
            incomplete.map(s => `scene #${s.sceneIndex} (${s.status})`).join(", "),
        );
      }

      // ── 1b. Load video record for duration + voiceover text ───────────────
      const [video] = await db
        .select()
        .from(videosTable)
        .where(eq(videosTable.id, videoId));

      // Respect the commercial duration the user selected (15 / 30 / 45 / 60s).
      const targetDuration = Number(video?.duration) || TARGET_OUTPUT_DURATION_SEC;
      // Voiceover/script is used for auto-narration and script-based captions.
      const rawVoiceover =
        (video?.voiceover as string | null) ||
        (video?.script as string | null) ||
        null;

      const sceneCount = scenes.length;
      const rawSceneDuration = scenes[0]?.durationSec ?? 5;
      const sceneDuration = rawSceneDuration;
      const requestedTransition = Math.min(options.transitionDuration ?? 0.5, rawSceneDuration * 0.3);
      const transitionType = options.transitionType ?? "fade";

      logger.info(
        { sceneCount, sceneDuration, requestedTransition },
        "[Assembler] Scene timing calculated (transitions finalized after audio probe)",
      );

      // ── 2. Download all scene videos to tmp ───────────────────────────────
      const sceneFiles: string[] = [];
      for (let i = 0; i < scenes.length; i++) {
        const scene = scenes[i]!;
        if (!scene.videoUrl) throw new Error(`Scene #${scene.sceneIndex} has no video URL`);

        const filePath = path.join(tmpDir, `scene${i}.mp4`);
        // Always re-sign the stored GCS URL - it may have expired (4-hour TTL).
        const freshSceneUrl = await refreshSignedUrl(scene.videoUrl);
        logger.info(
          { sceneIndex: scene.sceneIndex, url: freshSceneUrl.slice(0, 80) },
          "[Assembler] Downloading scene video",
        );
        // Guard against indefinite hangs on slow/failed scene downloads
        // Hard timeout per scene to prevent indefinite hangs
        const downloadPromise = downloadFile(freshSceneUrl, filePath);
        const timeoutPromise = new Promise((_, rej) => setTimeout(() => rej(new Error("Scene download timeout")), 120000));
        await Promise.race([downloadPromise, timeoutPromise]);
        sceneFiles.push(filePath);
      }

      // ── 3. Download optional assets ───────────────────────────────────────
      // Probe the first clip to detect whether Kling generated an audio stream.
      // v2.6 Native Audio clips always have audio; v2.5 clips are silent.
      const clipAudioFlags = await Promise.all(sceneFiles.map(file => probeHasAudio(file)));
      // Use the scene audio chain only when every input has an audio stream;
      // a mixed set would make FFmpeg fail on missing [n:a] inputs.
      const clipsHaveAudio = clipAudioFlags.length > 0 && clipAudioFlags.every(Boolean);
      logger.info({ clipsHaveAudio, clipAudioFlags }, "[Assembler] Clip audio probe complete");

      // Detect stored rotation metadata so we can physically transpose pixels in
      // the filter_complex (filter_complex bypasses FFmpeg's auto-rotate).
      const clipRotation = sceneFiles.length > 0
        ? await probeRotation(sceneFiles[0]!)
        : 0;
      logger.info({ clipRotation }, "[Assembler] Clip rotation probe complete");

      // Speech-aware transitions: for each boundary, probe whether the OUTGOING
      // clip ends in silence. If it does, keep the full requested crossfade; if
      // speech/ambient runs right to the last frame (the common native-audio
      // case), drop to an 80ms crossfade so the tail of a spoken line is not
      // audibly swallowed mid-word by a 500ms fade. Video and audio share the
      // same per-boundary duration, so the two streams can never drift apart.
      const transitionDurations: number[] = [];
      for (let i = 0; i < sceneCount - 1; i++) {
        const endsInSilence = await probeEndsInSilence(sceneFiles[i]!, sceneDuration);
        transitionDurations.push(endsInSilence ? requestedTransition : 0.08);
      }
      const totalOutputDuration =
        sceneCount * sceneDuration - transitionDurations.reduce((a, b) => a + b, 0);
      logger.info(
        { transitionDurations, totalOutputDuration },
        "[Assembler] Speech-aware transitions calculated",
      );

      let logoFile: string | null = null;
      if (options.logoUrl) {
        logoFile = path.join(tmpDir, "logo.png");
        logger.info("[Assembler] Downloading logo");
        await downloadFile(options.logoUrl, logoFile);
      }

      let musicFile: string | null = null;
      if (options.backgroundMusicUrl) {
        musicFile = path.join(tmpDir, "music.mp3");
        logger.info("[Assembler] Downloading background music");
        await downloadFile(options.backgroundMusicUrl, musicFile);
      } else if (fs.existsSync(DEFAULT_MUSIC_FILE)) {
        // Fall back to bundled ambient track - always add subtle background music
        musicFile = DEFAULT_MUSIC_FILE;
        logger.info("[Assembler] Using default ambient background music");
      }

      // ── 4. Prepare captions (only when explicitly requested for "Export with captions" renders) ──
      // Default behaviour is clean MP4 - captions are shown as a browser overlay in the UI.
      const captionsEnabled = options.captionsEnabled === true;
      const captionPreset: CaptionPreset = options.captionPreset ?? "clean";
      const captionX = clamp(options.captionX ?? 0.5, 0.05, 0.95);
      const captionY = clamp(options.captionY ?? 0.85, 0.05, 0.95);
      const captionScale = clamp(options.captionScale ?? 1.0, 0.25, 3.0);
      // Captions must match the dialogue actually passed to Veo - the verbatim
      // per-scene narration lines (never an AI paraphrase, never the whole script).
      // Timing is per-scene (real clip boundaries), not proportional char count.
      // Captions MUST come from the reviewed actual-audio transcript - never the
      // approved script, never the per-scene narrationLine. assemble.ts already
      // rejects captioned requests that lack a reviewed transcript.
      const captionsEntries = captionsEnabled
        ? transcriptToCaptionEntries((video as any).dialogueTranscript as TranscriptSegment[] | null)
        : [];

      // ── 5. Encode each requested output format ────────────────────────────
      for (let fi = 0; fi < outputFormats.length; fi++) {
        const format = outputFormats[fi]!;
        const assemblyId = assemblyIds[fi]!;
        const { width, height } = FORMAT_DIMS[format];

        // ── 5a. Branded end card for this format (derived from the project's
        // existing business intelligence + branding). Default ON so a
        // commercial never ends on a blank frame. A failure here is logged and
        // the render continues untouched (the card degrades, never the video).
        let endCardClip: string | null = null;
        let endCardDurationSec = 0;
        const endCardOpts = normalizeEndCardOptions(options.endCard);
        if (endCardOpts.enabled) {
          try {
            const [proj] = await db
              .select({ logoUrl: projectsTable.logoUrl })
              .from(projectsTable)
              .where(eq(projectsTable.id, video!.projectId));
            const signedLogo = await resolveProjectLogoUrl(video!.projectId, proj?.logoUrl ?? null);
            // The card inherits the commercial's own artistic style so "Smart
            // Auto" stays coherent with the footage it ends.
            let planStyle: string | null = null;
            try {
              const plan = JSON.parse((video as { cinematicPlan?: string | null }).cinematicPlan ?? "{}") as { visualStyle?: string };
              planStyle = plan.visualStyle ?? null;
            } catch { /* no plan - auto still works from sector + palette */ }
            const resolved = await resolveEndCardRender({
              projectId: video!.projectId,
              options: endCardOpts,
              signedLogoUrl: signedLogo,
              dims: { width, height },
              videoStyle: planStyle,
              seed: `${video!.projectId}:${format}:${assemblyId}`,
            });
            endCardClip = path.join(tmpDir, `endcard_${format}.mp4`);
            await renderEndCardClip(resolved.design, resolved.logoLayer, { width, height }, endCardOpts.durationSec, endCardClip);
            endCardDurationSec = endCardOpts.durationSec;
            logger.info(
              {
                format,
                style: resolved.design.style,
                headline: resolved.content.headlineLines.line1,
                headline2: resolved.content.headlineLines.line2,
                cta: resolved.content.cta,
                website: resolved.content.website,
                hasLogo: Boolean(resolved.logoLayer),
                headlineLines: resolved.layout.headlineLines.length,
              },
              "[Assembler] Animated branded end card rendered",
            );
          } catch (err) {
            logger.error({ err, format }, "[Assembler] End card render failed - continuing without end card");
            endCardClip = null;
            endCardDurationSec = 0;
          }
        }

        // Build the burned-in captions ASS file at this format's resolution.
        // captionX/captionY are normalized to the FULL output frame (not just
        // the content area) so they match 1:1 what the client saw when
        // dragging the caption box over the (possibly letterboxed) preview -
        // what-you-see-is-what-you-get.
        let formatAssFile: string | null = null;
                if (captionsEntries.length > 0) {
          formatAssFile = path.join(tmpDir, `captions_${format}.ass`);
          const events = captionPreset === "karaoke"
            ? buildKaraokeForScenes(captionsEntries)
            : captionsEntries.map(e => ({ startSec: e.startSec, endSec: e.endSec, assText: escapeAssText(e.text) }));

          fs.writeFileSync(
            formatAssFile,
            buildAssDocument(events, width, height, captionPreset, captionX, captionY, captionScale),
          );
        }

        const outputPath = path.join(tmpDir, `output_${format}.mp4`);

        logger.info(
          { format, width, height, assemblyId },
          "[Assembler] Starting FFmpeg encode",
        );

        // Mark as processing
        await db
          .update(commercialAssembliesTable)
          .set({ status: "processing", startedAt: new Date(), updatedAt: new Date() })
          .where(eq(commercialAssembliesTable.id, assemblyId));

        try {
          await encodeFormat({
            sceneFiles,
            logoFile,
            clipsHaveAudio,
            clipRotation,
            musicFile,
            assFile: formatAssFile,
            outputPath,
            width,
            height,
            sceneCount,
            sceneDuration,
            transitionDurations,
            transitionType,
            totalOutputDuration,
            endCardClip,
            endCardDurationSec,
            logoPosition: options.logoPosition ?? "br",
            logoOpacity: options.logoOpacity ?? 0.85,
          });

          // Upload to object storage
          const outputBuf = fs.readFileSync(outputPath);
          const fileSize = outputBuf.length;
          const videoUrl = await uploadAssembly(outputBuf, videoId, format);

          logger.info(
            { format, assemblyId, fileSize, url: videoUrl.slice(0, 80) },
            "[Assembler] Format complete - uploaded to storage",
          );

          await db
            .update(commercialAssembliesTable)
            .set({
              status: "complete",
              videoUrl,
              durationSec: String(
                (totalOutputDuration + (endCardClip ? Math.max(0, endCardDurationSec - END_CARD_FADE_SEC) : 0)).toFixed(2),
              ),
              fileSizeBytes: fileSize,
              completedAt: new Date(),
              updatedAt: new Date(),
            })
            .where(eq(commercialAssembliesTable.id, assemblyId));

          // Update video.videoUrl for the landscape (primary) format
          if (format === "landscape") {
            await db
              .update(videosTable)
              .set({
                videoUrl,
                renderStatus: "complete",
                renderCompletedAt: new Date(),
              })
              .where(eq(videosTable.id, videoId));
          }

          // Clean up per-format output to save disk
          fs.rmSync(outputPath, { force: true });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          logger.error({ err, format, assemblyId }, "[Assembler] Format encode failed");

          await db
            .update(commercialAssembliesTable)
            .set({
              status: "failed",
              errorMessage: msg.slice(0, 1000),
              completedAt: new Date(),
              updatedAt: new Date(),
            })
            .where(eq(commercialAssembliesTable.id, assemblyId));
        }
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      logger.info({ videoId }, "[Assembler] Temp directory cleaned up");
    }
  }
}

// ── FFmpeg encode per format ──────────────────────────────────────────────────

interface EncodeOptions {
  sceneFiles: string[];
  logoFile: string | null;
  clipsHaveAudio: boolean;
  clipRotation: number;
  musicFile: string | null;
  assFile: string | null;
  outputPath: string;
  width: number;
  height: number;
  sceneCount: number;
  sceneDuration: number;
  transitionDurations: number[];
  transitionType: TransitionType;
  totalOutputDuration: number;
  endCardClip: string | null;
  endCardDurationSec: number;
  logoPosition: "br" | "bl" | "tr" | "tl";
  logoOpacity: number;
}

const requestedXfadeFallback = 0.5;

async function encodeFormat(opts: EncodeOptions): Promise<void> {
  const {
    sceneFiles,
    logoFile,
    clipsHaveAudio,
    musicFile,
    assFile,
    outputPath,
    width,
    height,
    sceneCount,
    sceneDuration,
    transitionDurations,
    transitionType,
    totalOutputDuration,
    logoPosition,
    logoOpacity,
    clipRotation,
    endCardClip,
    endCardDurationSec,
  } = opts;

  const args: string[] = ["-y"];

  // ── Inputs ────────────────────────────────────────────────────────────────
  // Scene video inputs - duration is trimmed inside filter_complex via the
  // trim filter (more reliable than -t before -i when using filter_complex).
  for (const f of sceneFiles) {
    args.push("-i", f);
  }

  // Optional: logo image
  if (logoFile) {
    args.push("-loop", "1", "-i", logoFile);
  }

  // Optional: background music (looped forever, trimmed in filter)
  if (musicFile) {
    args.push("-stream_loop", "-1", "-i", musicFile);
  }

  // Optional: branded end card (an animated, pre-rendered card clip)
  if (endCardClip) {
    args.push("-i", endCardClip);
  }

  // ── Input index mapping ───────────────────────────────────────────────────
  let nextInputIdx = sceneCount;
  const logoIdx = logoFile ? nextInputIdx++ : null;
  const musicIdx = musicFile ? nextInputIdx++ : null;
  const endCardIdx = endCardClip ? nextInputIdx++ : null;

  // ── Build filter_complex ──────────────────────────────────────────────────
  const filters: string[] = [];

  // Step 1: Normalize each scene to target resolution + 30fps.
  // trim+setpts here (not -t before -i) guarantees the filter graph sees
  // exactly sceneDuration seconds of video per clip.
  //
  // filter_complex bypasses FFmpeg's built-in auto-rotate, so we must handle
  // rotation metadata manually.  If the source clips carry a rotation tag
  // (e.g. Kling stores 9:16 as 1920×1080 + rotate=90), we prepend a physical
  // transpose so pixels are correctly oriented before any scaling.
  const trimStr = sceneDuration.toFixed(3);
  const transposePrefix =
    clipRotation === 90  ? "transpose=1," :   // 90° clockwise
    clipRotation === 270 ? "transpose=2," :   // 90° counter-clockwise
    clipRotation === 180 ? "transpose=1,transpose=1," : // 180°
    "";                                        // 0° - no correction needed
  const scaleFilter =
    `trim=duration=${trimStr},setpts=PTS-STARTPTS,${transposePrefix}` +
    `scale=${width}:${height}:force_original_aspect_ratio=decrease,` +
    `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:black,` +
    `fps=30,setsar=1,format=yuv420p`;

  for (let i = 0; i < sceneCount; i++) {
    filters.push(`[${i}:v]${scaleFilter}[v${i}]`);
  }

  // Step 2: xfade transition chain (per-boundary durations: smooth fades where
  // the outgoing clip ends in silence, snappy cuts where it ends in speech)
  let prevLabel = "v0";
  let offset = 0;
  for (let i = 0; i < sceneCount - 1; i++) {
    const d = transitionDurations[i] ?? requestedXfadeFallback;
    offset += sceneDuration - d;
    const outLabel = i === sceneCount - 2 ? "vcat" : `x${i}${i + 1}`;
    filters.push(
      `[${prevLabel}][v${i + 1}]` +
        `xfade=transition=${transitionType}:duration=${d.toFixed(3)}:offset=${offset.toFixed(3)}` +
        `[${outLabel}]`,
    );
    prevLabel = outLabel;
  }

  // If only one scene, no xfade needed - just rename
  if (sceneCount === 1) {
    filters.push(`[v0]copy[vcat]`);
  }

  // Step 3: Logo overlay (if provided)
  let videoLabel = "vcat";
  if (logoIdx !== null) {
    // Aspect-aware placement: size the badge off the SHORT edge and keep a
    // proportional safe margin, so it can never dominate a portrait frame or
    // sit flush against the border.
    const placement = computeVideoLogoPlacement(width, height, logoPosition);
    const overlayXY = `${placement.xExpr}:${placement.yExpr}`;

    // Scale logo, apply opacity, then overlay
    const alphaVal = Math.max(0, Math.min(1, logoOpacity)).toFixed(2);
    filters.push(
      `[${logoIdx}:v]scale=${placement.logoWidth}:-2,format=rgba,colorchannelmixer=aa=${alphaVal}[logo_scaled]`,
    );
    filters.push(`[${videoLabel}][logo_scaled]overlay=${overlayXY}:format=auto:eval=init[vlogo]`);
    videoLabel = "vlogo";
  }

  // Step 4: ASS captions overlay
  if (assFile) {
    const assEscaped = assFile
      .replace(/\\/g, "\\\\")
      .replace(/:/g, "\\:")
      .replace(/'/g, "\\'");
    filters.push(`[${videoLabel}]ass='${assEscaped}'[vcap]`);
    videoLabel = "vcap";
  }

  // Step 4b: Branded end card. The still card gets a slow, subtle push-in and
  // is crossfaded from the last scene so the commercial resolves into the card
  // instead of cutting to a hard frame.
  const fullDuration = endCardClip
    ? totalOutputDuration + Math.max(0, endCardDurationSec - END_CARD_FADE_SEC)
    : totalOutputDuration;
  if (endCardClip && endCardIdx !== null) {
    const cardDur = endCardDurationSec.toFixed(3);
    const fadeD = END_CARD_FADE_SEC.toFixed(3);
    const xfadeOffset = Math.max(0, totalOutputDuration - END_CARD_FADE_SEC).toFixed(3);
    // The card clip already carries its own motion (logo reveal, light sweep,
    // staged type), so it only needs fitting to the delivery raster.
    filters.push(
      `[${endCardIdx}:v]trim=duration=${cardDur},setpts=PTS-STARTPTS,` +
        `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},` +
        `fps=30,setsar=1,format=yuv420p[cardv]`,
    );
    filters.push(`[${videoLabel}][cardv]xfade=transition=fade:duration=${fadeD}:offset=${xfadeOffset}[vout]`);
  } else if (videoLabel !== "vout") {
    filters.push(`[${videoLabel}]copy[vout]`);
  }

  // Step 5: Audio mixing (Kling v2.6 Native Audio)
  //
  // Primary path (clipsHaveAudio=true): extract audio from each Kling clip,
  // crossfade between scenes using acrossfade (mirrors video xfade timing),
  // then mix the optional music bed underneath at low volume.
  //
  // Fallback path (clipsHaveAudio=false, e.g. legacy v2.5 clips): use music only.
  // With a branded end card the audio timeline runs to the end of the card:
  // narration stays exactly where it was (scenes are untouched) and the music
  // bed carries on underneath the card, then fades out.
  const durStr = fullDuration.toFixed(3);
  const trimStr2 = sceneDuration.toFixed(3);

  if (clipsHaveAudio) {
    // Extract + resample audio from each clip
    for (let i = 0; i < sceneCount; i++) {
      filters.push(
        `[${i}:a]aresample=44100,atrim=0:${trimStr2},asetpts=PTS-STARTPTS[a${i}]`,
      );
    }

    // Acrossfade chain - transitions match video xfade duration
    if (sceneCount === 1) {
      filters.push(`[a0]copy[acat]`);
    } else {
      let prevLabel = "a0";
      for (let i = 1; i < sceneCount; i++) {
        const d = transitionDurations[i - 1] ?? requestedXfadeFallback;
        const outLabel = i === sceneCount - 1 ? "acat" : `ac${i}`;
        filters.push(
          `[${prevLabel}][a${i}]acrossfade=d=${d.toFixed(3)}:c1=tri:c2=tri[${outLabel}]`,
        );
        prevLabel = outLabel;
      }
    }

    // Mix with music bed (low volume) if available, otherwise use clip audio directly
    if (musicIdx !== null) {
      // apad pads the narration with silence after it ends so the timeline can
      // reach the card while the music bed keeps playing underneath it.
      filters.push(`[acat]volume=0.88,apad=whole_dur=${durStr}[aklng]`);
      filters.push(`[${musicIdx}:a]aresample=44100,volume=0.12,apad=whole_dur=${durStr}[mus]`);
      filters.push(
        `[aklng][mus]amix=inputs=2:duration=first:normalize=0,atrim=0:${durStr},asetpts=PTS-STARTPTS[aout]`,
      );
    } else {
      filters.push(`[acat]volume=0.88,apad=whole_dur=${durStr},atrim=0:${durStr},asetpts=PTS-STARTPTS[aout]`);
    }
  } else if (musicIdx !== null) {
    // Fallback: no clip audio - music only
    filters.push(
      `[${musicIdx}:a]aresample=44100,volume=0.85,atrim=0:${durStr},asetpts=PTS-STARTPTS[aout]`,
    );
  } else {
    // No audio at all - generate silence so FFmpeg doesn't fail the -map [aout]
    filters.push(
      `anullsrc=r=44100:cl=stereo,atrim=0:${durStr},asetpts=PTS-STARTPTS[aout]`,
    );
  }

  // Gentle audio fade-out over the final moments of the end card.
  let audioOutLabel = "aout";
  if (endCardClip) {
    const fadeStart = Math.max(0, fullDuration - 0.8).toFixed(3);
    filters.push(`[aout]afade=t=out:st=${fadeStart}:d=0.8[aoutfade]`);
    audioOutLabel = "aoutfade";
  }

  // ── Final FFmpeg command ───────────────────────────────────────────────────
  args.push("-filter_complex", filters.join(";\n"));
  args.push("-map", "[vout]");
  args.push("-map", `[${audioOutLabel}]`);

  // Video codec - H.264, CRF 22, superfast preset, B-frames disabled.
  //
  // Was previously "ultrafast" + "zerolatency" tune + CRF 18, which produced
  // ~33 Mbps (61MB for 15.5s) - 5-10x over normal delivery bitrates and
  // enough to blow past Supabase Storage's per-object size cap on its own
  // (see .agents/memory). Fixing that by switching to "veryfast" + CRF 22
  // fixed the size, but on this box's very limited CPU/RAM, "veryfast"'s
  // B-frame analysis (re-enabled once "zerolatency" was dropped) turned out
  // to cost FAR more than expected: the same 15.5s clip went from ~30s of
  // encode time (ultrafast, no B-frames) to over 7 minutes (veryfast, ~88%
  // B-frames) - close enough to the client's poll budget that it started
  // racing genuinely-slow-but-successful encodes against the auto-retry
  // timeout (see assemble.ts's dedup-runs-even-when-forced fix for the other
  // half of that bug). "superfast" + explicit `-bf 0` removes B-frames
  // entirely while CRF 22 + the maxrate cap below still fully control
  // output size - restoring near-ultrafast encode speed without giving back
  // the size fix.
  // Cap by TOTAL OUTPUT DURATION (not resolution) - Supabase Storage's
  // per-object size ceiling is a fixed byte count regardless of whether the
  // clip is landscape, square, or vertical, and the platform's commercials
  // range 15-90s (see the targetDuration picker), so a flat per-resolution
  // bitrate cap under-protects the longest tier. Budget a fixed ~32MB total
  // (bucket-level `file_size_limit` came back `null` - no per-bucket
  // override, and the project-wide ceiling isn't raiseable via the
  // service-role API, only the Supabase Dashboard - commonly ~50MB by
  // default) so every duration tier keeps the same ~18MB safety margin: a
  // 90s commercial caps around 2.8 Mbps (~31MB), while a 15s spot gets a
  // generous ~17 Mbps ceiling that CRF 22 will never actually reach - the
  // cap only bites on unusually complex/high-motion content either way.
  const TOTAL_SIZE_BUDGET_MB = 32;
  const audioBudgetMB = (128 * totalOutputDuration) / 8 / 1024; // 128kbps AAC track
  const videoBudgetMB = Math.max(TOTAL_SIZE_BUDGET_MB - audioBudgetMB, TOTAL_SIZE_BUDGET_MB * 0.5);
  const targetMaxrateKbps = Math.round((videoBudgetMB * 8192) / totalOutputDuration);
  args.push("-c:v", "libx264");
  args.push("-preset", "superfast");
  args.push("-bf", "0"); // no B-frames - the single biggest CPU cost on this box; CRF+maxrate still control size
  args.push("-crf", "22");
  args.push("-maxrate", `${targetMaxrateKbps}k`);
  args.push("-bufsize", `${targetMaxrateKbps * 2}k`);
  args.push("-pix_fmt", "yuv420p");

  // Audio codec - AAC 128kbps stereo
  args.push("-c:a", "aac");
  args.push("-b:a", "128k");
  args.push("-ar", "44100");
  args.push("-ac", "2");

  // Web optimisation - moov atom at front (progressive download / streaming)
  args.push("-movflags", "+faststart");

  // Stop encoding when the shortest stream (video) ends - prevents audio overrun
  args.push("-shortest");

  // Explicitly clear rotation metadata on the output so mobile browsers
  // (Chrome Android) don't apply a second rotation on top of the physical
  // pixel correction we already performed via the transpose filter above.
  args.push("-metadata:s:v:0", "rotate=0");

  // No extra duration flag - let the filter_complex determine duration
  args.push(outputPath);

  logger.info(
    { filterCount: filters.length, inputCount: sceneCount + (logoFile ? 1 : 0) + (musicFile ? 1 : 0), clipsHaveAudio },
    "[Assembler] Launching FFmpeg",
  );

  await runFFmpeg(args);
}

// ── ASS caption file builder ──────────────────────────────────────────────────

interface CaptionEntry {
  name: string;  // Scene name, e.g. "HOOK"
  startSec: number;
}

function buildASSCaptions(
  entries: CaptionEntry[],
  videoWidth: number,
  videoHeight: number,
): string {
  const CAPTION_DURATION_S = 2.0;
  const fontSize = Math.max(32, Math.round(videoWidth * 0.028));
  const marginV = Math.max(40, Math.round(videoHeight * 0.06));
  const outline = Math.max(2, Math.round(fontSize * 0.06));
  const shadow = Math.max(1, Math.round(fontSize * 0.03));

  function toAssTime(sec: number): string {
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const cs = Math.round((s % 1) * 100);
    return `${h}:${String(m).padStart(2, "0")}:${String(Math.floor(s)).padStart(2, "0")}.${String(cs).padStart(2, "0")}`;
  }

  const header = [
    "[Script Info]",
    "ScriptType: v4.00+",
    `PlayResX: ${videoWidth}`,
    `PlayResY: ${videoHeight}`,
    "Collisions: Normal",
    "WrapStyle: 2",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    // Alignment 2 = center-bottom; PrimaryColour = white, BackColour = semi-transparent black
    `Style: Label,Arial,${fontSize},&H00FFFFFF,&H000000FF,&H00000000,&H96000000,-1,0,0,0,100,100,2,0,3,${outline},${shadow},2,20,20,${marginV},1`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ].join("\n");

  const events = entries
    .map(e => {
      const start = toAssTime(e.startSec);
      const end = toAssTime(e.startSec + CAPTION_DURATION_S);
      // Bold + letter-spaced scene label
      return `Dialogue: 0,${start},${end},Label,,0,0,0,,{\\b1\\fsp3}${e.name}`;
    })
    .join("\n");

  return `${header}\n${events}\n`;
}

// ── Script-based subtitle builder ─────────────────────────────────────────────

interface SubtitleEntry {
  text: string;
  startSec: number;
  endSec: number;
}

/**
 * Splits a prepared narration script into timed subtitle entries.
 * Timing is estimated proportionally by character count across totalDuration.
 * Lines are word-wrapped at ~40 chars for comfortable mobile reading.
 */
function buildScriptSubtitles(script: string, totalDuration: number): SubtitleEntry[] {
  // Split on sentence boundaries
  const raw = script.replace(/([.!?])\s+/g, "$1\n").split(/\n/).map(s => s.trim()).filter(Boolean);
  if (raw.length === 0) return [];

  const totalChars = raw.reduce((sum, s) => sum + s.length, 0);
  const entries: SubtitleEntry[] = [];
  let currentTime = 0.1;

  for (const sentence of raw) {
    if (currentTime >= totalDuration - 0.3) break;
    // Duration proportional to character count; minimum 1.0s, capped at remaining time
    const estimated = Math.max(1.0, (sentence.length / totalChars) * totalDuration * 0.95);
    const endSec = Math.min(currentTime + estimated, totalDuration - 0.1);
    // Escape ASS control characters BEFORE wrapping so the literal "\N" line
    // break inserted by wrapSubtitleLine is never itself escaped.
    entries.push({ text: wrapSubtitleLine(escapeAssText(sentence), 40), startSec: currentTime, endSec });
    currentTime = endSec + 0.08; // brief gap between subtitle entries
  }

  return entries;
}

/** Karaoke variant: word-level colouring within each segment's own time window. */
function buildKaraokeForScenes(entries: SubtitleEntry[]): AssEvent[] {
  const out: AssEvent[] = [];
  for (const e of entries) {
    const dur = Math.max(0.5, e.endSec - e.startSec);
    for (const ev of buildKaraokeEvents(e.text, dur)) {
      out.push({ startSec: ev.startSec + e.startSec, endSec: ev.endSec + e.startSec, assText: ev.assText });
    }
  }
  return out;
}

function wrapSubtitleLine(text: string, maxChars: number): string {
  // Karaoke events arrive pre-wrapped (with \N line breaks) and carry inline
  // colour override tags like {\1c&H...&}; re-wrapping them here would break the
  // tags and re-join the lines, mangling the highlighted-word caption. Leave
  // already-wrapped / tagged text untouched.
  if (text.includes("\\") || text.includes("{")) return text;
  if (text.length <= maxChars) return text;
  const words = text.split(" ");
  const lines: string[] = [];
  let line = "";
  for (const w of words) {
    const candidate = line ? `${line} ${w}` : w;
    if (candidate.length <= maxChars) {
      line = candidate;
    } else {
      if (line) lines.push(line);
      line = w;
    }
  }
  if (line) lines.push(line);
  // ASS uses \N for hard line breaks
  return lines.join("\\N");
}

/** Strips/escapes characters that have special meaning in ASS override tags. */
function escapeAssText(text: string): string {
  return text.replace(/\\/g, "").replace(/[{}]/g, "");
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

function toAssTime(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const sv = sec % 60;
  const cs = Math.round((sv % 1) * 100);
  return `${h}:${String(m).padStart(2, "0")}:${String(Math.floor(sv)).padStart(2, "0")}.${String(cs).padStart(2, "0")}`;
}

/** A single ASS Dialogue event; assText may already contain inline override tags (e.g. karaoke word colouring). */
interface AssEvent {
  startSec: number;
  endSec: number;
  assText: string;
}

/**
 * Splits a narration script into per-word timing windows, grouped back into
 * the same sentence-level caption cards `buildScriptSubtitles` produces, but
 * emitting ONE event per word where only that word is tinted the highlight
 * colour - this is what creates the TikTok/Reels-style "current word pops"
 * animation once ffmpeg burns the sequence in (word timing is estimated
 * proportionally by character length; we don't have real ASR word timestamps).
 */
function buildKaraokeEvents(script: string, totalDuration: number): AssEvent[] {
  const BASE_COLOUR = "&H00FFFFFF"; // white (ASS &HAABBGGRR)
  const HIGHLIGHT_COLOUR = "&H0076E600"; // #00E676 brand green (ASS BGR) - matches the live preview highlight
  const MAX_LINE_CHARS = 24;
  const MAX_LINES = 2;

  const sentences = script.replace(/([.!?])\s+/g, "$1\n").split(/\n/).map(s => s.trim()).filter(Boolean);
  if (sentences.length === 0) return [];

  const totalChars = sentences.reduce((sum, s) => sum + s.length, 0);
  const events: AssEvent[] = [];
  let t = 0.1;

  for (const sentence of sentences) {
    if (t >= totalDuration - 0.3) break;
    const estimated = Math.max(1.0, (sentence.length / totalChars) * totalDuration * 0.95);
    const sentEnd = Math.min(t + estimated, totalDuration - 0.1);

    const words = escapeAssText(sentence).split(/\s+/).filter(Boolean);
    if (words.length === 0) continue;

    // Greedy-wrap words into at most MAX_LINES display lines.
    const lines: string[][] = [[]];
    for (const w of words) {
      const curLine = lines[lines.length - 1]!;
      const curLen = curLine.reduce((n, x) => n + x.length + 1, 0);
      if (curLen + w.length > MAX_LINE_CHARS && lines.length < MAX_LINES) {
        lines.push([w]);
      } else {
        curLine.push(w);
      }
    }
    const flatWords = lines.flat();

    // Distribute the sentence's time window across words proportional to word length.
    const totalWordChars = flatWords.reduce((n, w) => n + w.length, 0) || 1;
    const windows: Array<{ start: number; end: number }> = [];
    let wt = t;
    for (let i = 0; i < flatWords.length; i++) {
      const isLast = i === flatWords.length - 1;
      const share = Math.max(0.12, (flatWords[i]!.length / totalWordChars) * (sentEnd - t));
      const wEnd = isLast ? sentEnd : Math.min(wt + share, sentEnd - 0.02);
      windows.push({ start: wt, end: Math.max(wEnd, wt + 0.05) });
      wt = wEnd;
    }

    for (let activeIdx = 0; activeIdx < flatWords.length; activeIdx++) {
      let globalIdx = 0;
      const assLines = lines.map(lineWords =>
        lineWords
          .map(w => {
            const isActive = globalIdx++ === activeIdx;
            return isActive ? `{\\1c${HIGHLIGHT_COLOUR}&}${w}{\\1c${BASE_COLOUR}&}` : w;
          })
          .join(" "),
      );
      const { start, end } = windows[activeIdx]!;
      events.push({ startSec: start, endSec: end, assText: assLines.join("\\N") });
    }

    t = sentEnd + 0.08;
  }

  return events;
}

/**
 * Curated ASS style parameters per preset. Colours use ASS's &HAABBGGRR
 * format (AA=00 → opaque; colour channels are stored BGR, not RGB).
 * `highlightColour` is only meaningful for the "karaoke" preset (baked
 * directly into buildKaraokeEvents' inline override tags, not read from here
 * - kept in this table purely for documentation/consistency).
 */
const CAPTION_STYLES: Record<CaptionPreset, {
  primaryColour: string; outlineColour: string; backColour: string;
  bold: 0 | 1; italic: 0 | 1; borderStyle: 1 | 4;
  outlineMul: number; shadowMul: number; sizeMul: number; uppercase?: boolean;
}> = {
  clean:        { primaryColour: "&H00FFFFFF", outlineColour: "&H00000000", backColour: "&H00000000", bold: 0, italic: 0, borderStyle: 1, outlineMul: 1.0, shadowMul: 0,   sizeMul: 1.0 },
  boldPop:      { primaryColour: "&H0000FFFF", outlineColour: "&H00000000", backColour: "&H00000000", bold: 1, italic: 0, borderStyle: 1, outlineMul: 1.6, shadowMul: 0,   sizeMul: 1.15 },
  karaoke:      { primaryColour: "&H00FFFFFF", outlineColour: "&H00000000", backColour: "&H00000000", bold: 1, italic: 0, borderStyle: 1, outlineMul: 1.3, shadowMul: 0,   sizeMul: 1.05 },
  neonGlow:     { primaryColour: "&H00FFFF00", outlineColour: "&H00FFFFFF", backColour: "&H00000000", bold: 1, italic: 0, borderStyle: 1, outlineMul: 1.4, shadowMul: 0.3, sizeMul: 1.05 },
  cinematic:    { primaryColour: "&H00FFFFFF", outlineColour: "&H00000000", backColour: "&H00000000", bold: 0, italic: 1, borderStyle: 1, outlineMul: 0.6, shadowMul: 1.2, sizeMul: 0.9 },
  gradientChip: { primaryColour: "&H00FFFFFF", outlineColour: "&H00000000", backColour: "&H30AB47E9", bold: 1, italic: 0, borderStyle: 4, outlineMul: 0,   shadowMul: 0,   sizeMul: 0.95 },
  retroVHS:     { primaryColour: "&H0000FFFF", outlineColour: "&H00000000", backColour: "&H00000000", bold: 1, italic: 1, borderStyle: 1, outlineMul: 1.8, shadowMul: 0,   sizeMul: 1.05, uppercase: true },
  socialBubble: { primaryColour: "&H00FFFFFF", outlineColour: "&H00000000", backColour: "&H30993D1F", bold: 1, italic: 0, borderStyle: 4, outlineMul: 0,   shadowMul: 0,   sizeMul: 1.0 },
};

/**
 * Builds a complete .ass subtitle document with free-form positioning: every
 * Dialogue line gets an explicit `{\pos(x,y)}` override (Alignment=5, i.e.
 * the text block is centered on that point) so captionX/captionY map 1:1 to
 * wherever the client dragged the caption box on the preview - no reliance
 * on ASS's anchor/margin system, which only supports 9 fixed positions.
 */
function buildAssDocument(
  events: AssEvent[],
  videoWidth: number,
  videoHeight: number,
  preset: CaptionPreset,
  captionX: number,
  captionY: number,
  captionScale: number,
): string {
  const s = CAPTION_STYLES[preset];
  const baseFontSize = Math.max(38, Math.round(videoWidth * 0.033));
  let fontSize = Math.round(baseFontSize * s.sizeMul * captionScale);

  // Safe-area layout: captions must stay inside the actual frame (never spill
  // past the edges) and wrap identically to the browser preview.
  const aspect = videoWidth / videoHeight;
  const maxCharsBase = captionMaxCharsPerLine(aspect);
  // A bigger caption means fewer glyphs fit the same safe width, so the wrap
  // budget shrinks WITH the scale instead of overflowing the frame edges.
  const maxChars = Math.max(8, Math.round(maxCharsBase / Math.max(0.6, captionScale)));
  const safeRatio = captionMaxWidthRatio(aspect);
  const halfLineWidth = (videoWidth * safeRatio) / 2;
  const pad = 8;

  // Wrap every caption BEFORE layout so the vertical reserve reflects the REAL
  // line count of the tallest caption. A long sentence at a large scale
  // previously wrapped past the fixed 3-line reserve and pushed text off the
  // bottom of the frame.
  let wrappedEvents = events.map(e => ({ ...e, text: wrapSubtitleLine(e.assText, maxChars) }));
  let maxLines = Math.max(1, ...wrappedEvents.map(e => e.text.split("\\N").length));
  const availableHeight = videoHeight - 2 * pad;
  if (maxLines * fontSize * 1.2 > availableHeight) {
    // Too tall to fit: shrink the font and re-wrap with a proportionally wider
    // budget so the caption collapses into fewer lines and stays on-screen.
    const targetFontSize = Math.max(18, Math.floor(availableHeight / (maxLines * 1.2)));
    const widerMaxChars = Math.max(8, Math.round(maxChars * (fontSize / targetFontSize)));
    fontSize = targetFontSize;
    wrappedEvents = events.map(e => ({ ...e, text: wrapSubtitleLine(e.assText, widerMaxChars) }));
    maxLines = Math.max(1, ...wrappedEvents.map(e => e.text.split("\\N").length));
  }
  const halfBlockHeight = (maxLines * fontSize * 1.2) / 2;

  const baseOutline = Math.max(2, Math.round(fontSize * 0.07));
  const outline = Math.round(baseOutline * s.outlineMul);
  const shadow = Math.round(fontSize * 0.1 * s.shadowMul);

  // Estimate the widest wrapped line and clamp the centre-anchored block so it
  // can never hang past a frame edge - enforced for every aspect ratio
  // (9:16, 16:9, 4:5, 1:1) from the real probed frame, not a fixed assumption.
  const px = Math.min(
    Math.max(Math.round(clampCaptionX(captionX, captionScale) * videoWidth), Math.round(halfLineWidth) + pad),
    Math.max(Math.round(halfLineWidth) + pad, videoWidth - Math.round(halfLineWidth) - pad),
  );
  const py = Math.min(
    Math.max(Math.round(clampCaptionY(captionY, captionScale) * videoHeight), Math.round(halfBlockHeight) + pad),
    Math.max(Math.round(halfBlockHeight) + pad, videoHeight - Math.round(halfBlockHeight) - pad),
  );
  const posTag = `{\\pos(${px},${py})}`;

  const header = [
    "[Script Info]",
    "ScriptType: v4.00+",
    `PlayResX: ${videoWidth}`,
    `PlayResY: ${videoHeight}`,
    "Collisions: Normal",
    "WrapStyle: 2",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    // Alignment=5 (middle-center) - required so \pos anchors on the text block's center, matching a drag handle's semantics.
    `Style: Default,Arial,${fontSize},${s.primaryColour},&H000000FF,${s.outlineColour},${s.backColour},${s.bold},${s.italic},0,0,100,100,0,0,${s.borderStyle},${outline},${shadow},5,10,10,10,1`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ].join("\n");

  const body = wrappedEvents
    .map(e => {
      const text = s.uppercase ? e.text.toUpperCase() : e.text;
      return `Dialogue: 0,${toAssTime(e.startSec)},${toAssTime(e.endSec)},Default,,0,0,0,,${posTag}${text}`;
    })
    .join("\n");

  return `${header}\n${body}\n`;
}

// ── Object storage upload ─────────────────────────────────────────────────────

async function uploadAssembly(
  buffer: Buffer,
  videoId: number,
  format: OutputFormat,
): Promise<string> {
  const bucketId = process.env.DEFAULT_OBJECT_STORAGE_BUCKET_ID;
  if (!bucketId) throw new Error("DEFAULT_OBJECT_STORAGE_BUCKET_ID not set");

  const objectName = `renders/assembled/video-${videoId}-${format}-${Date.now()}.mp4`;
  const bucket = objectStorageClient.bucket(bucketId);
  await bucket.file(objectName).save(buffer, {
    metadata: { contentType: "video/mp4" },
  });

  logger.info(
    { objectName, bytes: buffer.length },
    "[Assembler] Uploaded assembled video to storage",
  );

  return signObjectURL({ bucketName: bucketId, objectName, method: "GET", ttlSec: 86_400 });
}

// ── FFmpeg runner ─────────────────────────────────────────────────────────────

function runFFmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    logger.info({ args: args.slice(0, 8) }, "[Assembler] FFmpeg starting");

    const proc = spawn(FFMPEG_BIN, args, {
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stderr = "";
    proc.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      reject(new Error("FFmpeg assembly timed out after 15 minutes"));
    }, 900_000);

    proc.on("close", code => {
      clearTimeout(timer);
      if (code !== 0) {
        // Last 2000 chars of stderr = most useful FFmpeg error
        const tail = stderr.slice(-2000);
        logger.error({ code, tail }, "[Assembler] FFmpeg exited with non-zero code");
        reject(new Error(`FFmpeg exited ${code}: ${tail}`));
      } else {
        // Log stderr even on success - reveals silent audio/stream warnings
        const stderrTail = stderr.slice(-3000);
        logger.info({ stderrTail }, "[Assembler] FFmpeg completed successfully");
        resolve();
      }
    });

    proc.on("error", err => {
      clearTimeout(timer);
      reject(new Error(`FFmpeg spawn error: ${err.message}`));
    });
  });
}

/** Composite a supplied transparent logo onto an existing rendered video. No AI or scene generation is invoked. */
/**
 * Builds the logo overlay filtergraph from ABSOLUTE frame pixels.
 *
 * This deliberately avoids `scale2ref`. scale2ref does NOT take a target pixel
 * size: it treats w/h as a ratio of the reference, computing
 * out_w = input_w * (w_expr / main_w). Feeding it `w=main_w*0.2` therefore
 * yields 2000 * (216/1080) = 400px wide for a 2000px logo on a 1080px frame,
 * and its height derivation is inconsistent with that - which is how the badge
 * came out 400x712 instead of 216x216. The vertical stretch turned the round
 * crest into an ellipse, and the oversized height pushed its top 223px above
 * the frame, clipping the book/star crown off entirely.
 *
 * Plain `scale` with an even pixel width and `-2` height derives the height
 * from the PNG's own aspect ratio, so the badge can never be distorted, and
 * `overlay` centres it on the caller's 0..1 anchor in real frame pixels.
 */
/**
 * Brand-protection placement for the assembled-video logo badge.
 *
 * Sizes the badge from the SHORT edge (so a portrait video or a cropped
 * landscape frame can never be dominated by the logo), keeps a proportional
 * safe margin, and keeps the height even via `scale=...:-2` so yuv420p
 * composition stays clean.
 */
export function computeVideoLogoPlacement(
  frameWidth: number,
  frameHeight: number,
  position: "br" | "bl" | "tr" | "tl" = "br",
  ratio = 0.12,
): { logoWidth: number; xExpr: string; yExpr: string; margin: number } {
  const w = Math.max(2, Math.round(frameWidth) || 1080);
  const h = Math.max(2, Math.round(frameHeight) || 1920);
  const short = Math.min(w, h);
  const margin = Math.max(16, Math.round(short * 0.03));
  const usable = Math.max(2, short - 2 * margin);
  const target = Math.max(2, Math.min(short * Math.max(0.02, Math.min(0.5, ratio)), usable));
  const logoWidth = Math.max(2, Math.round(target / 2) * 2);
  const left = position === "bl" || position === "tl";
  const top = position === "tl" || position === "tr";
  const xExpr = left ? `${margin}` : `${w - logoWidth - margin}`;
  const yExpr = top ? `${margin}` : `H-oh-${margin}`;
  return { logoWidth, xExpr, yExpr, margin };
}

export function buildLogoOverlayFilter(opts: {
  frameWidth: number;
  frameHeight: number;
  x: number;
  y: number;
  scale: number;
}): string {
  const frameWidth = Math.max(2, Math.round(opts.frameWidth) || 1080);
  const frameHeight = Math.max(2, Math.round(opts.frameHeight) || 1920);
  const scale = Math.min(1, Math.max(0.02, Number.isFinite(opts.scale) ? opts.scale : 0.2));
  const x = Math.min(1, Math.max(0, Number.isFinite(opts.x) ? opts.x : 0.82));
  const y = Math.min(1, Math.max(0, Number.isFinite(opts.y) ? opts.y : 0.82));
  // Even width keeps yuv420p happy; -2 lets ffmpeg derive the matching even height.
  const logoWidth = Math.max(2, Math.round((frameWidth * scale) / 2) * 2);
  return `[1:v]scale=${logoWidth}:-2,format=rgba,setsar=1[lg];[0:v]setsar=1[bs];[bs][lg]overlay=x=W*${x}-w/2:y=H*${y}-h/2[v]`;
}

export async function compositeLogoOnVideo(inputUrl: string, logoBuffer: Buffer, options: {
  projectId: number;
  videoId: number;
  x: number;
  y: number;
  scale: number;
}): Promise<{ url: string; bytes: number }> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "logo-overlay-"));
  const inputPath = path.join(tmpDir, "input.mp4");
  const logoPath = path.join(tmpDir, "logo.png");
  const outputPath = path.join(tmpDir, "output.mp4");
  try {
    await downloadFile(inputUrl, inputPath);
    fs.writeFileSync(logoPath, logoBuffer);
    const dims = await probeDimensions(inputPath);
    const filter = buildLogoOverlayFilter({
      frameWidth: dims.width, frameHeight: dims.height,
      x: options.x, y: options.y, scale: options.scale,
    });
    await runFFmpeg(["-y", "-i", inputPath, "-i", logoPath, "-filter_complex", filter,
      "-map", "[v]", "-map", "0:a?", "-c:v", "libx264", "-preset", "veryfast", "-crf", "22",
      "-pix_fmt", "yuv420p", "-c:a", "copy", "-movflags", "+faststart", outputPath]);
    const outputBuffer = fs.readFileSync(outputPath);
    const bucketId = process.env.DEFAULT_OBJECT_STORAGE_BUCKET_ID;
    if (!bucketId) throw new Error("Object storage is not configured");
    const objectName = `renders/assembled/video-${options.videoId}-logo-${Date.now()}.mp4`;
    await objectStorageClient.bucket(bucketId).file(objectName).save(outputBuffer, { metadata: { contentType: "video/mp4" } });
    const url = await signObjectURL({ bucketName: bucketId, objectName, method: "GET", ttlSec: 86_400 });
    return { url, bytes: outputBuffer.length };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** Reads a video's pixel dimensions via ffprobe so caption layout matches the real frame. */
function probeDimensions(filePath: string): Promise<{ width: number; height: number }> {
  return new Promise(resolve => {
    const proc = spawn("ffprobe", [
      "-v", "error",
      "-select_streams", "v:0",
      "-show_entries", "stream=width,height",
      "-of", "json",
      filePath,
    ], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    proc.stdout?.on("data", (d: Buffer) => { out += d.toString(); });
    proc.on("close", () => {
      try {
        const parsed = JSON.parse(out) as { streams?: Array<{ width?: number; height?: number }> };
        const s = parsed.streams?.[0];
        if (s && Number.isFinite(s.width) && Number.isFinite(s.height) && s.width! > 0 && s.height! > 0) {
          resolve({ width: s.width!, height: s.height! });
          return;
        }
      } catch { /* fall through to defaults */ }
      resolve({ width: 1920, height: 1080 });
    });
    proc.on("error", () => resolve({ width: 1920, height: 1080 }));
  });
}

/**
 * Composite reviewed-transcript captions onto an existing rendered video.
 * Pure FFmpeg/libass work - no AI, no scene generation, no re-render of media.
 * Mirrors compositeLogoOnVideo so captions and a logo can be chained onto the
 * same completed render without ever touching a model provider.
 */
export async function compositeCaptionsOnVideo(
  inputUrl: string,
  transcript: TranscriptSegment[] | null | undefined,
  options: {
    projectId: number;
    videoId: number;
    preset: CaptionPreset;
    x: number;
    y: number;
    scale: number;
  },
): Promise<{ url: string; bytes: number }> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "caption-overlay-"));
  const inputPath = path.join(tmpDir, "input.mp4");
  const assPath = path.join(tmpDir, "captions.ass");
  const outputPath = path.join(tmpDir, "output.mp4");
  try {
    await downloadFile(inputUrl, inputPath);
    const entries = transcriptToCaptionEntries(transcript ?? null);
    if (entries.length === 0) throw new Error("No reviewed transcript segments to caption");

    const { width, height } = await probeDimensions(inputPath);
    const preset = options.preset;
    const x = Math.min(1, Math.max(0, options.x));
    const y = Math.min(1, Math.max(0, options.y));
    const scale = Math.min(3.0, Math.max(0.25, options.scale));

    const events = preset === "karaoke"
      ? buildKaraokeForScenes(entries)
      : entries.map(e => ({ startSec: e.startSec, endSec: e.endSec, assText: escapeAssText(e.text) }));
    fs.writeFileSync(assPath, buildAssDocument(events, width, height, preset, x, y, scale));

    const assEscaped = assPath
      .replace(/\\/g, "\\\\")
      .replace(/:/g, "\\:")
      .replace(/'/g, "\\'");
    await runFFmpeg([
      "-y", "-i", inputPath,
      "-vf", `ass='${assEscaped}'`,
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-pix_fmt", "yuv420p",
      "-c:a", "copy", "-movflags", "+faststart",
      outputPath,
    ]);

    const outputBuffer = fs.readFileSync(outputPath);
    const bucketId = process.env.DEFAULT_OBJECT_STORAGE_BUCKET_ID;
    if (!bucketId) throw new Error("Object storage is not configured");
    const objectName = `renders/assembled/video-${options.videoId}-captions-${Date.now()}.mp4`;
    await objectStorageClient.bucket(bucketId).file(objectName).save(outputBuffer, { metadata: { contentType: "video/mp4" } });
    const url = await signObjectURL({ bucketName: bucketId, objectName, method: "GET", ttlSec: 86_400 });
    return { url, bytes: outputBuffer.length };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ── Audio stream probe ────────────────────────────────────────────────────────
// Runs ffprobe to read the stored rotation tag (in degrees: 0, 90, 180, 270).
// Kling sometimes stores portrait clips as 1920×1080 + rotate=90 rather than
// native 1080×1920.  filter_complex bypasses FFmpeg's auto-rotate, so we detect
// this and apply a transpose filter in the normalisation step to physically
// correct the pixel orientation before any scaling.
//
// Two encoding styles exist in the wild:
//   1. Legacy stream tag  - `tags.rotate = "90"` (older Kling / FFmpeg builds)
//   2. displaymatrix      - `side_data_list[*].rotation = -90` (newer builds)
// We probe with -show_streams -of json and check both.

function probeRotation(filePath: string): Promise<number> {
  return new Promise(resolve => {
    const proc = spawn("ffprobe", [
      "-v", "error",
      "-select_streams", "v:0",
      "-show_streams",
      "-of", "json",
      filePath,
    ], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    proc.stdout?.on("data", (d: Buffer) => { out += d.toString(); });
    proc.on("close", () => {
      try {
        const parsed = JSON.parse(out) as {
          streams?: Array<{
            tags?: { rotate?: string };
            side_data_list?: Array<{ rotation?: number }>;
          }>;
        };
        const stream = parsed.streams?.[0];
        // 1. Legacy stream tag (most common in Kling v2.5)
        const tagRot = parseInt(stream?.tags?.rotate ?? "", 10);
        if (Number.isFinite(tagRot) && tagRot !== 0) { resolve(tagRot); return; }
        // 2. displaymatrix side data (Kling v2.6+). rotation is stored as negative
        //    of the clockwise angle, e.g. -90 means 90° clockwise → transpose=1.
        const sideRot = stream?.side_data_list?.find(sd => sd.rotation !== undefined)?.rotation;
        if (typeof sideRot === "number" && sideRot !== 0) { resolve(Math.abs(sideRot)); return; }
        resolve(0);
      } catch {
        resolve(0);
      }
    });
    proc.on("error", () => resolve(0));
  });
}

// Runs ffprobe on a file and returns true if it contains at least one audio stream.
// Used to detect whether Kling v2.6 Native Audio generated audio in each clip.

// Runs silencedetect and reports whether the clip ENDS in silence (its final
// silence window reaches the very end of the clip). This is what decides whether
// a crossfade can safely consume the clip's tail without swallowing a word.
// -25dB matches the quiet ambient floor of native-audio clips: speech sits well
// above it, a spoken line that runs to the end has no final window at all.
function probeEndsInSilence(filePath: string, clipDurationSec: number): Promise<boolean> {
  return new Promise(resolve => {
    const proc = spawn("ffmpeg", [
      "-hide_banner", "-nostats", "-i", filePath,
      "-af", "silencedetect=noise=-25dB:d=0.10",
      "-f", "null", "/dev/null",
    ], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    proc.stderr?.on("data", (d: Buffer) => { err += d.toString(); });
    proc.on("close", () => {
      const ends = Array.from(err.matchAll(/silence_end:\s*([0-9.]+)/g)).map(m => parseFloat(m[1]!));
      const lastEnd = ends.length ? ends[ends.length - 1]! : 0;
      resolve(lastEnd >= clipDurationSec - 0.08);
    });
    proc.on("error", () => resolve(false));
  });
}

function probeHasAudio(filePath: string): Promise<boolean> {
  return new Promise(resolve => {
    const proc = spawn("ffprobe", [
      "-v", "error",
      "-select_streams", "a:0",
      "-show_entries", "stream=codec_type",
      "-of", "csv=p=0",
      filePath,
    ], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    proc.stdout?.on("data", (d: Buffer) => { out += d.toString(); });
    proc.on("close", () => resolve(out.trim().startsWith("audio")));
    proc.on("error", () => resolve(false));
  });
}

// ── Signed URL refresh ────────────────────────────────────────────────────────
// Kling scene videos are stored in GCS with a short-lived signed URL (4 h TTL).
// By the time the user triggers assembly (especially after a failed first attempt)
// the URL may have expired → HTTP 400.  We re-sign it from the embedded GCS path
// so the assembler always has a fresh URL regardless of when it runs.

async function refreshSignedUrl(storedUrl: string): Promise<string> {
  if (!storedUrl || !storedUrl.startsWith("http")) return storedUrl;
  try {
    const u = new URL(storedUrl);
    // pathname = "/{bucketName}/{objectName...}"
    const parts = u.pathname.split("/").filter(Boolean);
    if (parts.length < 2) return storedUrl;
    const bucketName = parts[0]!;
    const objectName = parts.slice(1).join("/");
    const fresh = await signObjectURL({ bucketName, objectName, method: "GET", ttlSec: 86_400 });
    logger.debug({ objectName }, "[Assembler] Re-signed expired GCS URL");
    return fresh;
  } catch (err) {
    logger.warn({ err }, "[Assembler] Failed to re-sign GCS URL - falling back to stored URL");
    return storedUrl;
  }
}

// ── File download helper ──────────────────────────────────────────────────────

async function downloadFile(url: string, destPath: string): Promise<void> {
  const res = await fetchWithRetry(url);
  if (!res.ok) throw new Error(`Download failed HTTP ${res.status}: ${url.slice(0, 80)}`);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(destPath, buf);
  logger.debug({ destPath, bytes: buf.length }, "[Assembler] File downloaded");
}

async function fetchWithRetry(
  url: string,
  maxAttempts = 4,
  baseMs = 2_000,
): Promise<Response> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fetch(url, { signal: AbortSignal.timeout(120_000) });
    } catch (err) {
      lastErr = err;
      if (attempt === maxAttempts) break;
      const delay = baseMs * 2 ** (attempt - 1) + Math.random() * 500;
      await new Promise(r => setTimeout(r, delay));
    }
  }
  throw lastErr;
}

// ── Availability check ────────────────────────────────────────────────────────

export function checkAssemblerRequirements(): { ready: boolean; missing: string[] } {
  const missing: string[] = [];
  if (!process.env.DEFAULT_OBJECT_STORAGE_BUCKET_ID) missing.push("DEFAULT_OBJECT_STORAGE_BUCKET_ID");
  return { ready: missing.length === 0, missing };
}

// ── Singleton ─────────────────────────────────────────────────────────────────

let _instance: CommercialAssembler | null = null;
export function getAssembler(): CommercialAssembler {
  if (!_instance) _instance = new CommercialAssembler();
  return _instance;
}
