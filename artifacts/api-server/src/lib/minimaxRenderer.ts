import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import pino from "pino";
import { objectStorageClient, signObjectURL } from "./objectStorage.js";
import { extractLastFramePng } from "./wanFfmpeg.js";
import { assembleSequentialClips } from "./grokRenderer.js";
import { withPhysicalContinuity } from "./physicalContinuity.js";
import type { CommercialRenderer, CommercialRenderJob, CommercialRenderResult, CommercialRendererCapabilities } from "./commercialRenderer.js";
import { db, klingSceneJobsTable } from "@workspace/db";
import { eq } from "drizzle-orm";

const logger = pino({ name: "minimaxRenderer" });

// ── MiniMax H3 Lite (Text-to-Video) via WaveSpeed.ai ──────────────────────────
// Primary video production model. Single unified WaveSpeed API key
// (WAVESPEED_AI_API_KEY) fronts MiniMax H3 Lite text-to-video. Verified against
// the public contract at wavespeed.ai/docs/docs-api/minimax/h3-lite/text-to-video:
//   1. POST {BASE_URL}/minimax/h3-lite/text-to-video
//      { prompt, aspect_ratio, resolution, duration, generate_audio }
//      -> { data: { id: "pred_..." } }
//   2. Poll GET {BASE_URL}/predictions/{id}/result until status === "completed"
//      (or a terminal failure). outputs[] carries the downloadable clip URL.
//
// MiniMax H3 generates native synchronized audio by default (the underlying
// MiniMax `generate_audio` flag defaults to true). We send generate_audio: true
// explicitly so WaveSpeed returns a video WITH speech/ambience rather than a
// silent clip. I2V continuity (first/last-frame) can be layered in later.

const BASE_URL = "https://api.wavespeed.ai/api/v3";
const T2V_MODEL_ID = "minimax/h3-lite/text-to-video";

/** 8s gives room for a full spoken line, same as the Veo path. */
export const MINIMAX_SCENE_DURATION_SEC = 8;
const MINIMAX_RESOLUTION = "768p";

const SUBMIT_MAX_ATTEMPTS = 3;
const POLL_MAX_ATTEMPTS = 90; // 90 × 10s = 15 min per scene
const POLL_INTERVAL_MS = 10_000;

export interface MinimaxSceneRenderRequest {
  sceneJobId: number;
  videoId: number;
  sceneIndex: number;
  prompt: string;
  aspectRatio: string;
  durationSec: number;
  /** true = new scene cut → text-to-video. false = continuity → also T2V in v1. */
  newSceneCut: boolean;
  sourceFrameUrl?: string | null;
}

export interface MinimaxSceneRenderResult {
  videoUrl: string;
  durationSec: number;
  providerTaskId?: string;
  /** Signed URL to the last frame of this clip - for a future I2V continuity scene. */
  lastFrameUrl?: string;
}

export interface MinimaxRequirementsResult {
  ready: boolean;
  missing: string[];
}

export function checkMinimaxRequirements(): MinimaxRequirementsResult {
  const missing: string[] = [];
  if (!process.env.WAVESPEED_AI_API_KEY) missing.push("WAVESPEED_AI_API_KEY");
  if (!process.env.DEFAULT_OBJECT_STORAGE_BUCKET_ID) missing.push("DEFAULT_OBJECT_STORAGE_BUCKET_ID");
  return { ready: missing.length === 0, missing };
}

/** MiniMax H3 Lite supports 21:9, 16:9, 4:3, 1:1, 3:4, 9:16. 4:5 → 3:4 (closest). */
function mapAspectRatioForMinimax(aspectRatio: string): string {
  if (aspectRatio === "9:16") return "9:16";
  if (aspectRatio === "1:1") return "1:1";
  if (aspectRatio === "4:5") return "3:4";
  return "16:9";
}

function apiKey(): string {
  const key = process.env.WAVESPEED_AI_API_KEY;
  if (!key) throw new Error("WAVESPEED_AI_API_KEY environment variable is not configured");
  return key;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function submitT2V(prompt: string, aspectRatio: string, durationSec: number): Promise<string> {
  const body = {
    prompt,
    aspect_ratio: mapAspectRatioForMinimax(aspectRatio),
    resolution: MINIMAX_RESOLUTION,
    duration: durationSec,
    generate_audio: true,
  };

  for (let attempt = 1; attempt <= SUBMIT_MAX_ATTEMPTS; attempt++) {
    const res = await fetch(`${BASE_URL}/${T2V_MODEL_ID}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey()}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });

    const text = await res.text();
    if (res.ok) {
      const json = JSON.parse(text) as { data?: { id?: string }; id?: string };
      const id = json.data?.id ?? json.id;
      if (!id) throw new Error(`WaveSpeed submit returned no prediction id: ${text.slice(0, 500)}`);
      return id;
    }

    if ((res.status === 429 || res.status >= 500) && attempt < SUBMIT_MAX_ATTEMPTS) {
      const delay = 10_000 * attempt;
      logger.warn({ attempt, maxAttempts: SUBMIT_MAX_ATTEMPTS, status: res.status, delay }, "[MinimaxRenderer] transient submit error - retrying");
      await sleep(delay);
      continue;
    }
    throw new Error(`WaveSpeed submit HTTP ${res.status}: ${text.slice(0, 500)}`);
  }
  throw new Error("WaveSpeed submit: exhausted retries");
}

interface WaveSpeedResult {
  status?: string;
  outputs?: unknown;
  error?: unknown;
}

async function pollResult(taskId: string): Promise<WaveSpeedResult> {
  for (let i = 0; i < POLL_MAX_ATTEMPTS; i++) {
    await sleep(POLL_INTERVAL_MS);

    let res: Response;
    try {
      res = await fetch(`${BASE_URL}/predictions/${encodeURIComponent(taskId)}/result`, {
        headers: { Authorization: `Bearer ${apiKey()}` },
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      logger.warn({ err, taskId, poll: i }, "[MinimaxRenderer] poll request failed - retrying next interval");
      continue;
    }

    const text = await res.text();
    if (!res.ok) {
      if (res.status === 429 || res.status >= 500) {
        logger.warn({ status: res.status, taskId, poll: i }, "[MinimaxRenderer] transient poll error - retrying next interval");
        continue;
      }
      throw new Error(`WaveSpeed poll HTTP ${res.status}: ${text.slice(0, 500)}`);
    }

    const json = JSON.parse(text) as { data?: WaveSpeedResult } & WaveSpeedResult;
    const result = (json.data ?? json) as WaveSpeedResult;
    const status = (result.status ?? "").toLowerCase();
    if (status === "completed") return result;
    if (["failed", "cancelled", "timeout", "deleted"].includes(status)) {
      throw new Error(`WaveSpeed task ${taskId} ${status}${result.error ? `: ${JSON.stringify(result.error).slice(0, 300)}` : ""}`);
    }
    // any other status (created/processing): keep polling
  }
  const timeoutMin = (POLL_MAX_ATTEMPTS * POLL_INTERVAL_MS) / 60_000;
  throw new Error(`WaveSpeed task ${taskId} timed out after ${timeoutMin} min`);
}

function extractVideoUrl(outputs: unknown): string | null {
  if (!Array.isArray(outputs) || outputs.length === 0) return null;
  const first = outputs[0];
  if (typeof first === "string" && first) return first;
  if (first && typeof first === "object") {
    const o = first as Record<string, unknown>;
    const url = o.video ?? o.url ?? o.file ?? o.video_url ?? (Array.isArray(o.urls) ? o.urls[0] : undefined);
    if (typeof url === "string" && url) return url;
  }
  return null;
}

async function downloadToFile(url: string, destPath: string): Promise<void> {
  const res = await fetch(url, { signal: AbortSignal.timeout(180_000) });
  if (!res.ok) throw new Error(`MiniMax video download HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(destPath, buf);
}

async function storeSceneMp4(localMp4Path: string, videoId: number, sceneIndex: number): Promise<string> {
  const bucketId = process.env.DEFAULT_OBJECT_STORAGE_BUCKET_ID;
  if (!bucketId) throw new Error("DEFAULT_OBJECT_STORAGE_BUCKET_ID not set");

  const buffer = fs.readFileSync(localMp4Path);
  const objectName = `renders/minimax/video-${videoId}-scene-${sceneIndex}.mp4`;
  await objectStorageClient.bucket(bucketId).file(objectName).save(buffer, { metadata: { contentType: "video/mp4" } });

  return signObjectURL({ bucketName: bucketId, objectName, method: "GET", ttlSec: 14_400 });
}

async function storeLastFramePng(localPngPath: string, videoId: number, sceneIndex: number): Promise<string> {
  const bucketId = process.env.DEFAULT_OBJECT_STORAGE_BUCKET_ID;
  if (!bucketId) throw new Error("DEFAULT_OBJECT_STORAGE_BUCKET_ID not set");

  const buffer = fs.readFileSync(localPngPath);
  const objectName = `renders/minimax/video-${videoId}-scene-${sceneIndex}-lastframe.png`;
  await objectStorageClient.bucket(bucketId).file(objectName).save(buffer, { metadata: { contentType: "image/png" } });

  return signObjectURL({ bucketName: bucketId, objectName, method: "GET", ttlSec: 86_400 });
}

export class MinimaxRenderer {
  /** Render one scene (text-to-video). In v1, continuity scenes also render
   * from text using the already-continuity-augmented prompt. */
  async renderScene(req: MinimaxSceneRenderRequest): Promise<MinimaxSceneRenderResult> {
    if (!checkMinimaxRequirements().ready) {
      throw new Error("MiniMax renderer is not configured");
    }
    const durationSec = Math.min(15, Math.max(4, Math.round(req.durationSec || MINIMAX_SCENE_DURATION_SEC)));

    logger.info(
      { sceneJobId: req.sceneJobId, videoId: req.videoId, sceneIndex: req.sceneIndex, mode: "T2V", durationSec, aspectRatio: mapAspectRatioForMinimax(req.aspectRatio) },
      "[MinimaxRenderer] Submitting to MiniMax H3 Lite (WaveSpeed)",
    );

    const taskId = await submitT2V(req.prompt, req.aspectRatio, durationSec);
    logger.info({ sceneJobId: req.sceneJobId, taskId }, "[MinimaxRenderer] Task submitted - polling");

    await this.persistSubmitted(req.sceneJobId, taskId);
    return this.finishScene(req, taskId, durationSec);
  }

  /** Re-attach to an already-submitted task (restart recovery) - no re-submit, no new charge. */
  async resumeScene(req: MinimaxSceneRenderRequest, taskId: string): Promise<MinimaxSceneRenderResult> {
    await this.persistSubmitted(req.sceneJobId, taskId);
    const durationSec = Math.min(15, Math.max(4, Math.round(req.durationSec || MINIMAX_SCENE_DURATION_SEC)));
    return this.finishScene(req, taskId, durationSec);
  }

  private async persistSubmitted(sceneJobId: number, taskId: string): Promise<void> {
    try {
      await db
        .update(klingSceneJobsTable)
        .set({ externalTaskId: taskId, status: "processing", updatedAt: new Date() })
        .where(eq(klingSceneJobsTable.id, sceneJobId));
    } catch (err) {
      logger.warn({ err, sceneJobId, taskId }, "[MinimaxRenderer] Could not persist task id (non-fatal)");
    }
  }

  private async finishScene(req: MinimaxSceneRenderRequest, taskId: string, durationSec: number): Promise<MinimaxSceneRenderResult> {
    const result = await pollResult(taskId);
    const url = extractVideoUrl(result.outputs);
    if (!url) {
      throw new Error(`WaveSpeed task completed with no video URL: ${JSON.stringify(result.outputs).slice(0, 500)}`);
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "minimax-scene-"));
    try {
      const mp4Path = path.join(tmpDir, "scene.mp4");
      const framePath = path.join(tmpDir, "lastframe.png");

      logger.info({ sceneJobId: req.sceneJobId }, "[MinimaxRenderer] Downloading finished clip");
      await downloadToFile(url, mp4Path);

      const videoUrl = await storeSceneMp4(mp4Path, req.videoId, req.sceneIndex);

      let lastFrameUrl: string | undefined;
      try {
        await extractLastFramePng(mp4Path, framePath);
        lastFrameUrl = await storeLastFramePng(framePath, req.videoId, req.sceneIndex);
      } catch (err) {
        // Non-fatal - only blocks a FUTURE continuity scene, not this one.
        logger.warn({ err, sceneJobId: req.sceneJobId }, "[MinimaxRenderer] Last-frame extraction failed (non-fatal)");
      }

      logger.info(
        { sceneJobId: req.sceneJobId, videoUrl, hasLastFrame: Boolean(lastFrameUrl) },
        "[MinimaxRenderer] Scene rendered and stored",
      );

      return {
        videoUrl,
        durationSec,
        providerTaskId: taskId,
        lastFrameUrl,
      };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

let _instance: MinimaxRenderer | null = null;
export function getMinimaxRenderer(): MinimaxRenderer {
  if (!_instance) _instance = new MinimaxRenderer();
  return _instance;
}

// ── Whole-video commercial renderer (the "Produce video" path) ────────────────

async function downloadToBuffer(url: string): Promise<Buffer> {
  const res = await fetch(url, { signal: AbortSignal.timeout(180_000) });
  if (!res.ok) throw new Error(`MiniMax clip download HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

const NO_TEXT_RULE =
  "CRITICAL: There is absolutely no text, lettering, numerals, logo, watermark, sign, label, caption, subtitle, or interface graphics anywhere in the frame. Every screen or device is blank, dark, or softly out of focus with no readable content.";

interface CinematicShot {
  duration?: number;
  environment?: string; subjectAction?: string; objectSupport?: string; objectHandling?: string;
  facialExpression?: string; bodyMovement?: string; cameraMovement?: string; lensStyle?: string;
  lighting?: string; visualEffects?: string; transition?: string; dialogue?: string;
  blocking?: string; soundDesign?: string;
}

interface CinematicPlanShape {
  visualStyle?: string; characterDescription?: string; environment?: string; lighting?: string;
  cameraLanguage?: string; performanceDirection?: string; shots?: CinematicShot[];
  soundDesign?: string;
}

function parseCinematicPlan(raw?: string | null): CinematicPlanShape | null {
  if (!raw) return null;
  try { return JSON.parse(raw) as CinematicPlanShape; } catch { return null; }
}

/** MiniMax H3 Lite T2V accepts whole-second durations 4-15. */
export function clampShotDuration(raw: unknown): number {
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n) || n <= 0) return MINIMAX_SCENE_DURATION_SEC;
  return Math.min(15, Math.max(4, n));
}

/** Build a single full-frame segment prompt from the cinematic plan + script. */
export function buildMinimaxCommercialPrompt(job: CommercialRenderJob, segmentIndex: number, segmentCount: number): string {
  const plan = parseCinematicPlan(job.cinematicPlan);
  const parts: string[] = [];
  if (segmentCount > 1) parts.push(`This is clip ${segmentIndex + 1} of ${segmentCount} of one continuous commercial.`);
  if (plan) {
    const fields: Array<[string, string | undefined]> = [
      ["Visual style", plan.visualStyle], ["Character", plan.characterDescription],
      ["Environment", plan.environment], ["Lighting", plan.lighting],
      ["Camera language", plan.cameraLanguage], ["Performance", plan.performanceDirection],
      ["Sound design", plan.soundDesign],
    ];
    for (const [label, value] of fields) {
      if (typeof value === "string" && value.trim()) parts.push(`${label}: ${value.trim()}`);
    }
    const segStart = job.segmentStartSec ?? 0;
    const segEnd = segStart + (job.durationSec ?? 15);
    const shots = plan.shots ?? [];
    const rawTotal = shots.reduce((sum, s) => sum + (Number.isFinite(s.duration) && s.duration! > 0 ? s.duration! : 0), 0);
    const scale = rawTotal > 0 && job.totalDurationSec ? job.totalDurationSec / rawTotal : 1;
    let cursor = 0;
    const shotLines: string[] = [];
    shots.forEach((shot, i) => {
      const d = (Number.isFinite(shot.duration) && shot.duration! > 0 ? shot.duration! : 5) * scale;
      const start = cursor; const end = start + d; cursor = end;
      if (end <= segStart || start >= segEnd) return;
      const shotFields: Array<[string, string | undefined]> = [
        ["Environment", shot.environment], ["Subject action", shot.subjectAction],
        ["Prop support", shot.objectSupport], ["Prop handling", shot.objectHandling],
        ["Facial expression", shot.facialExpression], ["Body movement", shot.bodyMovement],
        ["Camera movement", shot.cameraMovement], ["Lens", shot.lensStyle],
        ["Lighting", shot.lighting], ["Visual effects", shot.visualEffects], ["Transition", shot.transition],
        ["Blocking", shot.blocking], ["Sound design", shot.soundDesign],
      ];
      const present = shotFields.filter(([, v]) => typeof v === "string" && v.trim()) as Array<[string, string]>;
      if (present.length) shotLines.push(`Shot ${i + 1}:\n${present.map(([l, v]) => `${l}: ${v.trim()}`).join("\n")}`);
    });
    if (shotLines.length) parts.push(shotLines.join("\n\n"));
  }
  if (job.script && job.script.trim()) {
    // MiniMax H3 generates native audio (generate_audio defaults true). Drive it
    // to speak the customer's approved words - verbatim, nothing else - while the
    // soundDesign cues shape synchronized ambience/music.
    parts.push(
      `STRICT AUDIO RULE: the only intelligible speech allowed is this exact approved dialogue, verbatim and in order: "${job.script.trim()}". Speak these words only, with natural pacing, emotion, and a distinct character voice. Never speak, sing, paraphrase, or narrate the visual action, camera direction, or stage direction, and add no other words or voices. Natural synchronized ambience and music are allowed and must not obscure the dialogue. The character's lip movement, breath, and microexpressions must match these exact words.`,
    );
  }
  else if (job.storyboard && job.storyboard.trim()) {
    parts.push(`Storyboard: ${job.storyboard.trim()}`);
    parts.push("Audio: generate only natural, synchronized environmental ambience and music appropriate to the scene. No intelligible speech.");
  }
  parts.push("Generate ONE single full-frame continuous cinematic shot filling the entire frame. Never create split-screen, grids, panels, contact sheets, or picture-in-picture.");
  parts.push(NO_TEXT_RULE);
  return withPhysicalContinuity(parts.join("\n\n")).slice(0, 7000);
}

/**
 * Whole-video renderer for the Commercial Studio "Produce video" flow.
 * Splits the target duration into <=15s MiniMax H3 Lite segments, generates
 * each via WaveSpeed, then splices them back into one MP4 stored under the same
 * grok-object:// reference scheme the media/logo/refine routes already resolve.
 */
export class MinimaxCommercialRenderer implements CommercialRenderer {
  readonly name = "MinimaxCommercialRenderer";
  readonly description = "MiniMax H3 Lite (WaveSpeed) text-to-video commercial generation";
  readonly capabilities: CommercialRendererCapabilities = {
    supportsVoiceover: true,
    supportsFootage: true,
    supportsCaptions: false,
    maxResolution: "1080p",
  };

  isAvailable(): boolean {
    return Boolean(process.env.WAVESPEED_AI_API_KEY && process.env.DEFAULT_OBJECT_STORAGE_BUCKET_ID);
  }

  async render(job: CommercialRenderJob): Promise<CommercialRenderResult> {
    if (!this.isAvailable()) throw new Error("MiniMax video generation is not configured");
    const bucket = process.env.DEFAULT_OBJECT_STORAGE_BUCKET_ID;
    if (!bucket) throw new Error("Object storage is not configured");

    const targetDurationSec = Math.min(60, Math.max(1, Math.round(job.durationSec ?? 15)));
    const clips: Buffer[] = [];
    let cursor = 0;

    const plan = parseCinematicPlan(job.cinematicPlan);
    const shots = (plan?.shots ?? []).filter((s): s is NonNullable<typeof s> => s && typeof s === "object");
    const usePerShot = shots.length >= 2;

    if (usePerShot) {
      // One T2V request per planned shot so each shot's own direction (action,
      // expression, camera, lighting, dialogue) drives a focused clip instead of
      // being flattened into a single 15s "continuous shot" prompt.
      for (let i = 0; i < shots.length; i++) {
        const shot = shots[i]!;
        const shotDur = clampShotDuration(shot.duration);
        const singlePlan = { ...plan, shots: [shot] };
        const shotJob: CommercialRenderJob = {
          ...job,
          cinematicPlan: JSON.stringify(singlePlan),
          script: shot.dialogue?.trim() ? shot.dialogue.trim() : job.script,
          durationSec: shotDur,
          totalDurationSec: targetDurationSec,
          segmentStartSec: cursor,
          segmentIndex: i + 1,
          segmentCount: shots.length,
        };
        const prompt = buildMinimaxCommercialPrompt(shotJob, i, shots.length);
        logger.info({ videoId: job.videoId, shot: i + 1, shotCount: shots.length, shotDur }, "[MinimaxRenderer] Submitting per-shot segment");
        const taskId = await submitT2V(prompt, job.aspectRatio, shotDur);
        const result = await pollResult(taskId);
        const url = extractVideoUrl(result.outputs);
        if (!url) throw new Error(`MiniMax shot ${i + 1} completed with no video URL`);
        clips.push(await downloadToBuffer(url));
        cursor += shotDur;
      }
    } else {
      const segmentCount = Math.ceil(targetDurationSec / 15);
      for (let i = 0; i < segmentCount; i++) {
        const segStart = i * 15;
        const segDuration = Math.min(15, Math.max(4, targetDurationSec - segStart));
        const prompt = buildMinimaxCommercialPrompt(
          { ...job, segmentStartSec: segStart, segmentIndex: i + 1, segmentCount, durationSec: segDuration, totalDurationSec: targetDurationSec },
          i,
          segmentCount,
        );
        logger.info({ videoId: job.videoId, segment: i + 1, segmentCount, segDuration }, "[MinimaxRenderer] Submitting commercial segment");
        const taskId = await submitT2V(prompt, job.aspectRatio, segDuration);
        const result = await pollResult(taskId);
        const url = extractVideoUrl(result.outputs);
        if (!url) throw new Error("MiniMax commercial segment completed with no video URL");
        clips.push(await downloadToBuffer(url));
        cursor += segDuration;
      }
    }
    if (clips.length === 0) throw new Error("MiniMax render produced no usable clips");

    const assembled = await assembleSequentialClips(clips);
    const key = `commercial/minimax/${job.videoId}/${Date.now()}-assembled.mp4`;
    await objectStorageClient.bucket(bucket).file(key).save(assembled, { metadata: { contentType: "video/mp4" } });
    const videoUrl = `grok-object://${encodeURIComponent(bucket)}/${key.split("/").map(encodeURIComponent).join("/")}`;
    logger.info({ videoId: job.videoId, clips: clips.length, durationSec: cursor, bytes: assembled.length }, "[MinimaxRenderer] Commercial assembled and stored");
    return { videoUrl, durationSec: cursor, sceneJobIds: [] };
  }
}
