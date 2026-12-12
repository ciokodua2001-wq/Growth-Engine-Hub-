import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import pino from "pino";
import { objectStorageClient, signObjectURL } from "./objectStorage.js";
import { extractLastFramePng } from "./wanFfmpeg.js";
import { db, klingSceneJobsTable } from "@workspace/db";
import { eq } from "drizzle-orm";

const logger = pino({ name: "minimaxRenderer" });

// ── MiniMax H3 Lite (Text-to-Video) via WaveSpeed.ai ──────────────────────────
// Primary video production model. Single unified WaveSpeed API key
// (WAVESPEED_AI_API_KEY) fronts MiniMax H3 Lite text-to-video. Verified against
// the public contract at wavespeed.ai/docs/docs-api/minimax/h3-lite/text-to-video:
//   1. POST {BASE_URL}/minimax/h3-lite/text-to-video
//      { prompt, aspect_ratio, resolution, duration }
//      -> { data: { id: "pred_..." } }
//   2. Poll GET {BASE_URL}/predictions/{id}/result until status === "completed"
//      (or a terminal failure). outputs[] carries the downloadable clip URL.
//
// v1 is text-to-video ONLY: continuity scenes (newSceneCut=false) are also
// rendered from text using the already continuity-augmented prompt rather than
// a MiniMax image-to-video model. This keeps the integration to the exact
// model the operator requested; I2V continuity can be layered in later.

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
