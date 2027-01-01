/**
 * Automatic branded end card for the single-pass provider renderers
 * (Grok / MiniMax / Kling) that don't go through the scene assembler.
 *
 * Takes a finished commercial, renders the project's end card at the video's
 * own dimensions, and appends it with a crossfade while extending the audio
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
import { projectsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { objectStorageClient, signObjectURL } from "./objectStorage.js";
import { resolveReportLogoUrl } from "./reportLogo.js";
import {
  END_CARD_FADE_SEC,
  fetchLogoBuffer,
  normalizeEndCardOptions,
  renderEndCardPng,
  resolveEndCardContent,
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

function runFFprobe(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const proc = spawn("ffprobe", args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    proc.stdout.on("data", (d) => { out += d.toString(); });
    proc.on("error", reject);
    proc.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error("ffprobe failed"))));
  });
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
}

/**
 * Append the project's branded end card to an already-encoded commercial.
 * Returns a stable `grok-object://` reference for the new file, or null when
 * the card is disabled or could not be produced.
 */
export async function appendEndCardToVideo(args: AppendEndCardArgs): Promise<string | null> {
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
    const signedLogo = await resolveReportLogoUrl(project?.logoUrl ?? null);
    const content = await resolveEndCardContent(args.projectId, opts, signedLogo);
    const logoBuf = signedLogo ? await fetchLogoBuffer(signedLogo) : null;
    const card = await renderEndCardPng(content, { width, height }, logoBuf);
    const cardPath = path.join(tmpDir, "endcard.png");
    fs.writeFileSync(cardPath, card.png);

    const mainDur = info.durationSec;
    const cardDur = opts.durationSec;
    const fade = Math.min(END_CARD_FADE_SEC, cardDur / 3, mainDur / 4);
    const totalDur = mainDur + cardDur - fade;
    const offset = Math.max(0, mainDur - fade);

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
    // Slow push-in on the card so the ending feels animated, not a static slide.
    filters.push(
      `[1:v]zoompan=z='min(zoom+0.00035,1.05)':d=1:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'` +
        `:s=${width}x${height}:fps=30,format=yuv420p,trim=duration=${cardDur.toFixed(3)},` +
        `setpts=PTS-STARTPTS[vcard]`,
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
    await runFFmpeg([
      "-y",
      "-i", inputPath,
      // Explicit 30fps on the looped still: without it the image input defaults
      // to 25fps and the card segment comes out ~17% short, pulling the whole
      // tail out of sync with the padded audio.
      "-loop", "1", "-framerate", "30", "-t", cardDur.toFixed(3), "-i", cardPath,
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
    ]);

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
        hasLogo: Boolean(logoBuf),
      },
      "[endcard] Branded end card appended",
    );

    return `${GROK_STORAGE_REFERENCE_PREFIX}${encodeURIComponent(bucketId)}/${key.split("/").map(encodeURIComponent).join("/")}`;
  } catch (err) {
    logger.error({ err, videoId: args.videoId, provider: args.provider }, "[endcard] Could not append end card - keeping original render");
    return null;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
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
