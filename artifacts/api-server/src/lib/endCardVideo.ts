/**
 * Automatic branded end card for the single-pass provider renderers
 * (Grok / MiniMax / Kling) that don't go through the scene assembler.
 *
 * Takes a finished commercial, renders the project's end card at the video's
 * own dimensions as a short animation (logo reveal, light sweep, staged type),
 * and appends it with a crossfade while extending the audio
 * track with silence - narration and lip-sync are untouched, the card simply
 * lands after the last frame and fades the tail out.
 *
 * Returns a new stable `grok-object://` reference, or null when the card is
 * disabled or cannot be produced (a failed card must never fail a render).
 */

import { spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import pino from "pino";
import { db } from "@workspace/db";
import { projectsTable, videosTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { objectStorageClient, signObjectURL } from "./objectStorage.js";
import { resolveProjectLogoUrl } from "./reportLogo.js";
import type { EndCardDesign, LogoLayer } from "./endCardDesign.js";
import {
  END_CARD_FADE_SEC,
  aspectRatioForDims,
  normalizeEndCardOptions,
  renderEndCardFrame,
  resolveEndCardRender,
} from "./endCard.js";

const logger = pino({ name: "endCardVideo" });
const GROK_STORAGE_REFERENCE_PREFIX = "grok-object://";

function runFFmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    proc.stderr.on("data", (d) => { stderr += d.toString().slice(0, 4000); });
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited ${code}: ${stderr.slice(-1200)}`));
    });
  });
}

/**
 * Same as runFFmpeg, but the process reads an image stream on stdin - this is
 * how the animated end card frames reach the encoder without writing hundreds
 * of PNGs to disk.
 */
function runFFmpegStreaming(args: string[], feed: (stdin: NodeJS.WritableStream) => Promise<void>): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn("ffmpeg", args, { stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    proc.stderr.on("data", (d) => { stderr += d.toString().slice(0, 4000); });
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited ${code}: ${stderr.slice(-1200)}`));
    });
    feed(proc.stdin).catch((err) => {
      try { proc.stdin.destroy(); } catch { /* already closed */ }
      reject(err);
    });
  });
}

function writeFrame(stdin: NodeJS.WritableStream, buf: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    if (stdin.write(buf)) resolve();
    else stdin.once("drain", () => resolve());
    stdin.once("error", reject);
  });
}

function runFFprobe(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const proc = spawn("ffprobe", args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    proc.stdout.on("data", (d) => { out += d.toString(); });
    proc.on("error", reject);
    proc.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error("ffprobe failed"))));
  });
}

/**
 * Render the animated end card as a standalone video-only clip. Used by the
 * scene assembler, which needs the card as an ffmpeg *input* rather than a
 * still image, so the reveal actually plays inside the final commercial.
 */
export async function renderEndCardClip(
  design: EndCardDesign,
  logoLayer: LogoLayer | null,
  dims: { width: number; height: number },
  durationSec: number,
  outPath: string,
): Promise<void> {
  const FPS = 30;
  const frames = Math.max(2, Math.round(durationSec * FPS));
  const width = dims.width % 2 === 0 ? dims.width : dims.width - 1;
  const height = dims.height % 2 === 0 ? dims.height : dims.height - 1;
  await runFFmpegStreaming(
    [
      "-y",
      "-f", "image2pipe", "-c:v", "png", "-framerate", String(FPS), "-i", "-",
      "-vf", `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,format=yuv420p`,
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "14",
      "-pix_fmt", "yuv420p", "-r", String(FPS),
      "-movflags", "+faststart",
      "-an",
      outPath,
    ],
    async (stdin) => {
      for (let i = 0; i < frames; i += 1) {
        const progress = frames <= 1 ? 1 : i / (frames - 1);
        await writeFrame(stdin, await renderEndCardFrame(design, progress, logoLayer, durationSec));
      }
      stdin.end();
    },
  );
}

interface ClipInfo {
  width: number;
  height: number;
  durationSec: number;
  hasAudio: boolean;
  rotation: number;
}

async function probeClip(file: string): Promise<ClipInfo> {
  const raw = await runFFprobe([
    "-v", "error", "-print_format", "json", "-show_streams", "-show_format", file,
  ]);
  const parsed = JSON.parse(raw) as {
    streams?: Array<{ codec_type?: string; width?: number; height?: number; duration?: string; tags?: Record<string, string>; side_data_list?: Array<{ rotation?: number }> }>;
    format?: { duration?: string };
  };
  const video = parsed.streams?.find((s) => s.codec_type === "video");
  if (!video) throw new Error("No video stream in rendered commercial");
  let rotation = 0;
  const side = video.side_data_list?.find((s) => typeof s.rotation === "number");
  if (side?.rotation) rotation = Math.abs(side.rotation) % 360;
  else if (video.tags?.rotate) rotation = Math.abs(Number(video.tags.rotate)) % 360;
  // A rotated portrait clip is stored landscape - swap back to true orientation.
  const swap = rotation === 90 || rotation === 270;
  const width = Math.max(2, Math.round(Number(video.width) || 1920));
  const height = Math.max(2, Math.round(Number(video.height) || 1080));
  const durationSec = Number(parsed.format?.duration ?? video.duration ?? 0) || 0;
  return {
    width: swap ? height : width,
    height: swap ? width : height,
    durationSec,
    hasAudio: Boolean(parsed.streams?.some((s) => s.codec_type === "audio")),
    rotation,
  };
}

async function downloadTo(url: string, dest: string): Promise<void> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Download failed (${res.status})`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 1024) throw new Error("Downloaded video is empty");
  fs.writeFileSync(dest, buf);
}

async function toFetchableUrl(storedUrl: string): Promise<string> {
  if (!storedUrl.startsWith(GROK_STORAGE_REFERENCE_PREFIX)) return storedUrl;
  const ref = storedUrl.slice(GROK_STORAGE_REFERENCE_PREFIX.length);
  const slash = ref.indexOf("/");
  if (slash <= 0) throw new Error("Invalid storage reference");
  const bucketName = decodeURIComponent(ref.slice(0, slash));
  const objectName = ref.slice(slash + 1).split("/").map(decodeURIComponent).join("/");
  return signObjectURL({ bucketName, objectName, method: "GET", ttlSec: 300 });
}

export interface AppendEndCardArgs {
  /** Signed URL or `grok-object://` reference of the finished commercial. */
  videoUrl: string;
  projectId: number;
  videoId: number;
  /** Storage namespace the provider already owns (keeps downstream validation happy). */
  provider: "grok" | "minimax";
  /** Optional per-video overrides (same shape as the studio's endCard options). */
  options?: unknown;
  /**
   * Creative lock. The studio preview and the applied export must resolve to
   * the *same* design, so callers pass a deterministic seed derived from the
   * project + aspect ratio rather than anything time- or call-based.
   */
  seed?: string;
}

export interface AppendEndCardResult {
  ref: string;
  width: number;
  height: number;
  mainDurationSec: number;
  totalDurationSec: number;
  style: string;
  aspectRatio: string;
  headline: string;
  headlineLines: { line1: string; line2: string | null };
  cta: string;
  website: string;
  hasLogo: boolean;
  bytes: number;
}

/**
 * Append the project's branded end card to an already-encoded commercial.
 * Returns a stable `grok-object://` reference for the new file, or null when
 * the card is disabled or could not be produced.
 */
export async function appendEndCardToVideoDetailed(args: AppendEndCardArgs): Promise<AppendEndCardResult | null> {
  const opts = normalizeEndCardOptions(args.options);
  if (!opts.enabled || process.env.END_CARD_DISABLED === "true") return null;
  const bucketId = process.env.DEFAULT_OBJECT_STORAGE_BUCKET_ID;
  if (!bucketId) return null;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "endcard-"));
  try {
    const inputPath = path.join(tmpDir, "input.mp4");
    await downloadTo(await toFetchableUrl(args.videoUrl), inputPath);
    const info = await probeClip(inputPath);
    if (!info.durationSec || info.durationSec < 0.5) throw new Error("Commercial has no measurable duration");

    const width = info.width % 2 === 0 ? info.width : info.width - 1;
    const height = info.height % 2 === 0 ? info.height : info.height - 1;

    const [project] = await db
      .select({ logoUrl: projectsTable.logoUrl })
      .from(projectsTable)
      .where(eq(projectsTable.id, args.projectId));
    const signedLogo = await resolveProjectLogoUrl(args.projectId, project?.logoUrl ?? null);
    // The commercial's own artistic direction feeds the card's "Smart Auto"
    // style choice, so the outro belongs to the film it ends.
    let videoStyle: string | null = null;
    try {
      const [v] = await db
        .select({ plan: videosTable.cinematicPlan })
        .from(videosTable)
        .where(eq(videosTable.id, args.videoId));
      const parsed = JSON.parse(v?.plan ?? "{}") as { visualStyle?: string };
      videoStyle = parsed.visualStyle ?? null;
    } catch { /* no plan - auto still resolves from sector + palette */ }
    const resolved = await resolveEndCardRender({
      projectId: args.projectId,
      options: opts,
      signedLogoUrl: signedLogo,
      dims: { width, height },
      aspectRatio: aspectRatioForDims({ width, height }),
      videoStyle,
      seed: args.seed ?? `${args.projectId}:${args.videoId}`,
    });
    const { content, design, layout, logoLayer } = resolved;

    const mainDur = info.durationSec;
    const cardDur = opts.durationSec;
    const fade = Math.min(END_CARD_FADE_SEC, cardDur / 3, mainDur / 4);
    const totalDur = mainDur + cardDur - fade;
    const offset = Math.max(0, mainDur - fade);
    const CARD_FPS = 30;
    const frameCount = Math.max(2, Math.round(cardDur * CARD_FPS));

    const transpose =
      info.rotation === 90 ? "transpose=1," :
      info.rotation === 270 ? "transpose=2," :
      info.rotation === 180 ? "transpose=1,transpose=1," : "";

    const filters: string[] = [];
    filters.push(
      `[0:v]${transpose}fps=30,scale=${width}:${height}:force_original_aspect_ratio=decrease,` +
        `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,format=yuv420p,` +
        `trim=duration=${mainDur.toFixed(3)},setpts=PTS-STARTPTS[vmain]`,
    );
    // The card arrives as an already-animated PNG stream (logo reveal, light
    // sweep, staged type) - just fit it to the delivery raster.
    filters.push(
      `[1:v]fps=${CARD_FPS},scale=${width}:${height}:force_original_aspect_ratio=decrease,` +
        `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,format=yuv420p,` +
        `trim=duration=${cardDur.toFixed(3)},setpts=PTS-STARTPTS[vcard]`,
    );
    filters.push(
      `[vmain][vcard]xfade=transition=fade:duration=${fade.toFixed(3)}:offset=${offset.toFixed(3)}[vout]`,
    );

    const totalStr = totalDur.toFixed(3);
    if (info.hasAudio) {
      // Extend the audio bed with silence under the card and ease the tail out.
      const fadeOutStart = Math.max(0, totalDur - 0.9);
      filters.push(
        `[0:a]aresample=44100,atrim=0:${mainDur.toFixed(3)},asetpts=PTS-STARTPTS,` +
          `apad=whole_dur=${totalStr},atrim=0:${totalStr},asetpts=PTS-STARTPTS,` +
          `afade=t=out:st=${fadeOutStart.toFixed(3)}:d=0.9[aout]`,
      );
    } else {
      filters.push(`anullsrc=r=44100:cl=stereo,atrim=0:${totalStr},asetpts=PTS-STARTPTS[aout]`);
    }

    const TOTAL_SIZE_BUDGET_MB = 32;
    const audioBudgetMB = (128 * totalDur) / 8 / 1024;
    const videoBudgetMB = Math.max(TOTAL_SIZE_BUDGET_MB - audioBudgetMB, TOTAL_SIZE_BUDGET_MB * 0.5);
    const maxrate = Math.round((videoBudgetMB * 8192) / totalDur);

    const outPath = path.join(tmpDir, "out.mp4");
    await runFFmpegStreaming([
      "-y",
      "-i", inputPath,
      // The card is an animated PNG stream piped in at exactly CARD_FPS, so the
      // segment length matches the padded audio to the frame.
      "-f", "image2pipe", "-c:v", "png", "-framerate", String(CARD_FPS), "-i", "-",
      "-filter_complex", filters.join(";\n"),
      "-map", "[vout]",
      "-map", "[aout]",
      "-c:v", "libx264",
      "-preset", "superfast",
      "-bf", "0",
      "-crf", "22",
      "-maxrate", `${maxrate}k`,
      "-bufsize", `${maxrate * 2}k`,
      "-pix_fmt", "yuv420p",
      "-c:a", "aac",
      "-b:a", "128k",
      "-ar", "44100",
      "-ac", "2",
      "-movflags", "+faststart",
      "-shortest",
      "-metadata:s:v:0", "rotate=0",
      outPath,
    ], async (stdin) => {
      for (let i = 0; i < frameCount; i += 1) {
        const progress = frameCount <= 1 ? 1 : i / (frameCount - 1);
        const frame = await renderEndCardFrame(design, progress, logoLayer, cardDur);
        await writeFrame(stdin, frame);
      }
      stdin.end();
    });

    const outBuf = fs.readFileSync(outPath);
    if (outBuf.length < 1024) throw new Error("End-card render produced an empty file");

    const key = `commercial/${args.provider}/${args.videoId}/endcard/${Date.now()}.mp4`;
    await objectStorageClient
      .bucket(bucketId)
      .file(key)
      .save(outBuf, { metadata: { contentType: "video/mp4" } });

    logger.info(
      {
        videoId: args.videoId,
        provider: args.provider,
        width,
        height,
        mainDur,
        totalDur,
        bytes: outBuf.length,
        headline: content.headline,
        cta: content.cta,
        website: content.website,
        style: design.style,
        aspectRatio: layout.width + "x" + layout.height,
        frames: frameCount,
        hasLogo: Boolean(logoLayer),
      },
      "[endcard] Branded end card appended",
    );

    return {
      ref: `${GROK_STORAGE_REFERENCE_PREFIX}${encodeURIComponent(bucketId)}/${key.split("/").map(encodeURIComponent).join("/")}`,
      width,
      height,
      mainDurationSec: mainDur,
      totalDurationSec: totalDur,
      style: design.style,
      aspectRatio: aspectRatioForDims({ width, height }),
      headline: content.headline,
      headlineLines: content.headlineLines,
      cta: content.cta,
      website: content.website,
      hasLogo: Boolean(logoLayer),
      bytes: outBuf.length,
    };
  } catch (err) {
    logger.error({ err, videoId: args.videoId, provider: args.provider }, "[endcard] Could not append end card - keeping original render");
    return null;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Deterministic creative lock for a project + delivery shape. The preview, the
 * rendered commercial and any later "Apply end card" pass all use this, so what
 * the studio shows is exactly what lands in the file - and background
 * re-renders never reshuffle the design.
 */
export function endCardSeed(projectId: number, aspectRatio: string): string {
  return `p${projectId}:a${aspectRatio}`;
}

/** Thin wrapper for callers that only need the new storage reference. */
export async function appendEndCardToVideo(args: AppendEndCardArgs): Promise<string | null> {
  const result = await appendEndCardToVideoDetailed(args);
  return result?.ref ?? null;
}

/**
 * End-card exports live under `.../endcard/...`. Anything matching already
 * carries a card, so appending again would stack two outros back to back.
 */
export function isEndCardUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  return url.toLowerCase().includes("/endcard/");
}

/** The render recorded BEFORE any end card was appended, when known. */
export async function getPreEndCardUrl(videoId: number): Promise<string | null> {
  const [video] = await db.select({ cinematicPlan: videosTable.cinematicPlan }).from(videosTable)
    .where(eq(videosTable.id, videoId));
  if (!video?.cinematicPlan) return null;
  try {
    const plan = JSON.parse(video.cinematicPlan) as { branding?: { preEndCardVideoUrl?: unknown } };
    const url = plan.branding?.preEndCardVideoUrl;
    return typeof url === "string" && url.trim() ? url.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Remember the pristine (card-free) source for a video so every later card
 * application - automatic or user-triggered, however many times - starts from
 * the same footage instead of compounding onto the previous card. Written once;
 * never overwritten, because the first recorded source is the true original.
 */
export async function persistPreEndCardUrl(videoId: number, url: string | null | undefined): Promise<void> {
  if (!url || isEndCardUrl(url)) return;
  const existing = await getPreEndCardUrl(videoId);
  if (existing) return;
  const [video] = await db.select({ cinematicPlan: videosTable.cinematicPlan }).from(videosTable)
    .where(eq(videosTable.id, videoId));
  let plan: Record<string, unknown> = {};
  try {
    plan = JSON.parse(video?.cinematicPlan ?? "{}") as Record<string, unknown>;
  } catch {
    plan = {};
  }
  const branding = (plan.branding && typeof plan.branding === "object" ? plan.branding : {}) as Record<string, unknown>;
  branding.preEndCardVideoUrl = url;
  plan.branding = branding;
  await db.update(videosTable)
    .set({ cinematicPlan: JSON.stringify(plan) })
    .where(eq(videosTable.id, videoId));
}

/**
 * Picks the source an end card may safely be appended to: the caller's
 * up-to-date render when it is still card-free (it may legitimately carry a
 * logo, captions, etc.), else the recorded pre-card original. Returns
 * pristine=false when every candidate already has a card.
 */
export async function resolveEndCardFreeSource(
  videoId: number,
  candidates: Array<string | null | undefined>,
): Promise<{ url: string | null; pristine: boolean }> {
  for (const candidate of candidates) {
    if (candidate && !isEndCardUrl(candidate)) return { url: candidate, pristine: true };
  }
  const pre = await getPreEndCardUrl(videoId);
  if (pre && !isEndCardUrl(pre)) return { url: pre, pristine: true };
  return { url: candidates.find(Boolean) ?? null, pristine: false };
}

/** Per-video end-card overrides, if the studio stored any in the cinematic plan. */
export function endCardOptionsFromPlan(cinematicPlan: string | null | undefined): unknown {
  if (!cinematicPlan) return undefined;
  try {
    const plan = JSON.parse(cinematicPlan) as { endCard?: unknown; branding?: { endCard?: unknown } };
    return plan.endCard ?? plan.branding?.endCard ?? undefined;
  } catch {
    return undefined;
  }
}
