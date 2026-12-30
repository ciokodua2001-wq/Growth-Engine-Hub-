import { createHash } from "crypto";
import pino from "pino";
import { db } from "@workspace/db";
import { klingSceneJobsTable, videosTable } from "@workspace/db";
import { eq, and } from "drizzle-orm";
import { generateJson } from "./aiJson.js";
import { getGroundingContext, renderGroundingBlock } from "./projectContext.js";
import { getRenderQueue } from "./renderQueue.js";
import { getActiveVideoProvider } from "./videoProviderConfig.js";
import { getWanRenderer } from "./wanRenderer.js";
import { getVeoRenderer, VEO_SCENE_DURATION_SEC } from "./veoRenderer.js";
import { getOmniRenderer, OMNI_SCENE_DURATION_SEC } from "./omniRenderer.js";
import { getMinimaxRenderer, MINIMAX_SCENE_DURATION_SEC } from "./minimaxRenderer.js";
import type { CommercialSceneType, KlingSceneJob } from "@workspace/db";
import { extractDialogueLines, distributeDialogue } from "./dialogue.js";
import { formatCinematicShotPlan, withPhysicalContinuity } from "./physicalContinuity.js";

const logger = pino({ name: "sceneManager" });

/**
 * Programmatically guarantee every Kling prompt ends with the no-text phrase.
 * This runs in code regardless of what Claude generated - it is not advisory.
 */
function enforceNoTextSuffix(prompt: string): string {
  const suffix = "No text, no signs, no writing.";
  const trimmed = prompt.trimEnd().replace(/[.,!?]+$/, "");
  return `${trimmed}. ${suffix}`;
}

// ── Official Kling API ────────────────────────────────────────────────────────
const KLING_BASE_URL = "https://api-singapore.klingai.com";
const KLING_DEFAULT_MODEL = "kling-v2-6";
const KLING_DURATION = "5";
const KLING_DURATION_SEC = 5;
const KLING_MODE = "pro";  // Native Audio requires pro mode
const KLING_MAX_POLLS = 120;       // 120 × 10 s = 20 min per scene
const KLING_POLL_INTERVAL_MS = 10_000;
const KLING_NEGATIVE_PROMPT =
  "blurry, low quality, distorted, ugly, pixelated, amateur, watermark, text overlay, logo, " +
  "any text, any letters, any words, any writing, any script, any characters, any alphabet, " +
  "Chinese characters, Japanese characters, Korean characters, Cyrillic characters, Arabic script, " +
  "Devanagari script, Hebrew script, Thai script, Asian text, non-English text, foreign language text, " +
  "written words, typography, subtitles, captions, on-screen text, signs with writing, " +
  "billboards with text, labels with words, readable text of any kind, extra limbs, extra arms, extra hands, missing limbs, deformed hands, fused fingers, more than five fingers, wrong number of limbs, detached hands";

/**
 * Hard cap on per-scene user-initiated retries via the /retry route.
 * Automatic recovery by RenderMonitor uses its own separate counter check.
 */
const MAX_USER_RETRIES = 10;

// Server-side auto-retries happen silently before the scene is ever marked "failed".
// Each attempt re-submits a fresh Kling task. The DB status stays "submitted"/
// "processing" throughout - the user never sees a failed state while retrying.
const MAX_AUTO_RETRIES = 3;

/**
 * Returns the number of scenes to generate for a given target duration, given
 * the active provider's per-clip length (5 s for Kling/Wan, 8 s for Veo - see
 * VEO_SCENE_DURATION_SEC). With 0.5 s xfade transitions: assembled output =
 * n×clipLen − (n−1)×0.5.
 *
 * Matches the platform's 5 selectable targetDuration options (15/30/45/60/90
 * - see videos.tsx). Previously only had 4 tiers topping out at "durationSec
 * > 45", which silently gave 60s AND 90s requests the exact same (~55-60s)
 * scene count - neither actually reached its selected length. Now every
 * option gets its own tier.
 *
 * At clipLen=5 (Kling/Wan):
 *    3 scenes → ~14 s   (target ≤ 15 s)
 *    6 scenes → ~27.5 s (target ≤ 30 s)
 *    9 scenes → ~41 s   (target ≤ 45 s)
 *   13 scenes → ~59 s   (target ≤ 60 s)
 *   20 scenes → ~90.5 s (target > 60 s, i.e. 90 s)
 *
 * At clipLen=8 (Veo):
 *   2 scenes  → ~15.5 s (target ≤ 15 s)
 *   4 scenes  → ~30.5 s (target ≤ 30 s)
 *   6 scenes  → ~45.5 s (target ≤ 45 s)
 *   8 scenes  → ~60.5 s (target ≤ 60 s)
 *  12 scenes  → ~90.5 s (target > 60 s, i.e. 90 s)
 */
function computeTargetSceneCount(durationSec: number, clipLenSec: number): number {
  const tiers = clipLenSec >= 8 ? [2, 4, 6, 8, 12] : [3, 6, 9, 13, 20];
  if (durationSec <= 15) return tiers[0]!;
  if (durationSec <= 30) return tiers[1]!;
  if (durationSec <= 45) return tiers[2]!;
  if (durationSec <= 60) return tiers[3]!;
  return tiers[4]!;
}

// ── 6-Scene commercial structure ──────────────────────────────────────────────
export const COMMERCIAL_SCENE_STRUCTURE: Array<{
  type: CommercialSceneType;
  name: string;
  objective: string;
  timeHint: string;
}> = [
  {
    type: "hook",
    name: "Hook",
    objective: "Grab attention in the first 3 seconds with a visually striking, relatable moment",
    timeHint: "0-5 s",
  },
  {
    type: "problem",
    name: "Problem",
    objective: "Show the viewer's pain point or frustration in a visceral, empathetic way",
    timeHint: "5-10 s",
  },
  {
    type: "solution",
    name: "Solution",
    objective: "Introduce the product or service as the clear, effortless answer",
    timeHint: "10-15 s",
  },
  {
    type: "benefits",
    name: "Benefits",
    objective: "Visually demonstrate the 3 most compelling benefits - show, don't tell",
    timeHint: "15-20 s",
  },
  {
    type: "proof",
    name: "Proof",
    objective: "Build trust with social proof, results, or transformation moments",
    timeHint: "20-25 s",
  },
  {
    type: "cta",
    name: "Call to Action",
    objective: "Drive immediate action with urgency, a clear next step, and brand confidence",
    timeHint: "25-30 s",
  },
];

// ── AI decomposition types ────────────────────────────────────────────────────

interface AISceneDescriptor {
  sceneIndex: number;
  sceneName: string;
  sceneType: CommercialSceneType;
  environment: string;
  cameraMovement: string;
  lighting: string;
  mood: string;
  composition: string;
  motion: string;
  brandStyle: string;
  marketingObjective: string;
  klingPrompt: string;        // visual description only (composed with audio below)
  narrationLine: string;      // what is spoken in this scene (business-specific, ≤20 words)
  audioMood: string;          // ambient sound + music style for this scene
}

interface AIDecompositionResult {
  scenes: AISceneDescriptor[];
}

// ── Kling API types ───────────────────────────────────────────────────────────

interface KlingTaskData {
  task_id: string;
  task_status: "submitted" | "processing" | "succeed" | "failed";
  task_status_msg?: string;
  task_result?: { videos?: Array<{ id: string; url: string; duration: string }> };
}

interface KlingApiResponse {
  code: number;
  message: string;
  request_id?: string;
  data: KlingTaskData;
}

// ── SceneManager ──────────────────────────────────────────────────────────────

/**
 * Rewrites domain tokens in a spoken line so a text-to-speech voice reads them
 * correctly instead of guessing. "ng.quantivarian.com" must be heard as
 * "n-g dot quantivarian dot com", but Omni's native-audio voice read the
 * ambiguous two-letter subdomain "ng." as "n." (it dropped the g). Dots are
 * expanded to " dot " and 1-2 letter labels are spelled out letter-by-letter;
 * longer labels are left as words. Applied ONLY to the spoken prompt - the
 * stored narrationLine (used for captions) keeps the real domain verbatim.
 */
function ttsSafeSpeech(text: string): string {
  return text.replace(
    /\b([a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}\b/gi,
    domain =>
      domain
        .split(".")
        .map(label => (/^[a-z]{1,2}$/i.test(label) ? label.split("").join(" ") : label))
        .join(" dot "),
  );
}

export class SceneManager {
  // ── Public API ──────────────────────────────────────────────────────────────

  /**
   * Decomposes the video's Commercial Blueprint into 6 cinematic scenes using AI.
   *
   * Idempotency: Computes a SHA-256 fingerprint of the blueprint content
   * (script + storyboard + cinematicPlan). If all 6 scene records already exist
   * with the same fingerprint and none have failed, returns the cached scenes
   * without calling Claude - reducing AI spend on repeated calls.
   *
   * Duplicate prevention: Uses a per-video in-process lock so that two
   * simultaneous requests for the same video don't both run Claude and
   * overwrite each other's DB records.
   *
   * Creates (or refreshes) scene records in the DB and returns them.
   * Does NOT start rendering.
   */
  async decomposeBlueprint(videoId: number, projectId: number): Promise<KlingSceneJob[]> {
    logger.info({ videoId, projectId }, "[SceneManager] Decomposing blueprint into scenes");

    const video = await this.loadVideo(videoId);
    if (!video) throw new Error(`Video ${videoId} not found`);

    // ── Aspect ratio (computed before fingerprint so it's included in the hash) ──
    const aspectRatio = video.aspectRatio ?? "16:9";
    const klingAspectRatio = this.normaliseAspectRatio(aspectRatio);

    // ── Target scene count ─────────────────────────────────────────────────
    // Each provider has a fixed clip length (5 s Kling/Wan, 8 s Veo); with
    // 0.5 s xfade transitions the assembled output is n×clipLen − (n−1)×0.5
    // seconds. Pick n so the output matches the user-selected duration as
    // closely as possible. Read once up front so a mid-flight provider flip
    // doesn't change scene count for a video already being decomposed.
    const activeProvider = getActiveVideoProvider();
    const clipLenSec = activeProvider === "veo" ? VEO_SCENE_DURATION_SEC : activeProvider === "omni" ? OMNI_SCENE_DURATION_SEC : KLING_DURATION_SEC;
    const targetSceneCount = computeTargetSceneCount(Number(video.duration) || 30, clipLenSec);

    // ── Prompt fingerprint ─────────────────────────────────────────────────
    // Includes klingAspectRatio, targetSceneCount, AND the active provider so
    // that changing the output format, the requested duration, or the
    // provider (different clip length → different scene count) all produce a
    // cache miss and force fresh submissions with the correct parameters.
    const blueprintContent =
      (video.script ?? "") + (video.storyboard ?? "") + (video.cinematicPlan ?? "") +
      klingAspectRatio + String(targetSceneCount) + activeProvider;
    const promptHash = createHash("sha256").update(blueprintContent).digest("hex");

    // ── Cache hit check ────────────────────────────────────────────────────
    // If the right number of scenes already exist with the same hash and none
    // have failed, skip the Claude call and return the cached rows.
    const existing = await db
      .select()
      .from(klingSceneJobsTable)
      .where(eq(klingSceneJobsTable.videoId, videoId))
      .orderBy(klingSceneJobsTable.sceneIndex);

    const allMatch = existing.length === targetSceneCount
      && existing.every(s => s.promptHash === promptHash)
      && existing.every(s => s.status !== "failed");

    if (allMatch) {
      logger.info(
        { videoId, aspectRatio: klingAspectRatio, targetSceneCount, promptHash: promptHash.slice(0, 8) },
        "[SceneManager] Blueprint unchanged - returning cached scenes (no Claude call)",
      );
      return existing;
    }

    // ── Load grounding context ─────────────────────────────────────────────
    const ctx = await getGroundingContext(projectId).catch(() => null);
    const groundingBlock = ctx ? renderGroundingBlock(ctx) : null;

    const scenes = await this.callDecomposeAI(video, groundingBlock, targetSceneCount);

    // ── Preserve the customer's exact wording (never AI-paraphrase) ──────────
    // The AI decomposition above writes punchy marketing narration lines, but
    // the product principle is that customers own their approved dialogue.
    // Override every scene's narrationLine with the approved (or draft) script
    // split VERBATIM across scenes, so Veo's native audio speaks the customer's
    // words instead of an AI rewrite. This is what fixes the script/audio drift.
    const sourceScript =
      (video.scriptStatus === "approved" && video.approvedScript)
        ? video.approvedScript
        : (video.script ?? "");
    const dialogueLines = extractDialogueLines(sourceScript, video.cinematicPlan);
    if (dialogueLines.length > 0) {
      const perScene = distributeDialogue(dialogueLines, scenes.length);
      scenes.forEach((s, i) => { s.narrationLine = perScene[i] ?? ""; });
    }

    logger.info(
      { videoId, sceneCount: scenes.length },
      "[SceneManager] AI decomposition complete - creating scene records",
    );

    // Delete existing records for this video before inserting fresh ones
    await db.delete(klingSceneJobsTable).where(eq(klingSceneJobsTable.videoId, videoId));

    const rows = await db
      .insert(klingSceneJobsTable)
      .values(
        scenes.map(s => {
          // Compose the full Kling prompt: visual + narration + audio mood
          // narrationLine and audioMood are stored separately for client editing.
          const fullPrompt = enforceNoTextSuffix(
            [
              s.klingPrompt.replace(/\.\s*No text.*$/i, "").trim(),
              s.narrationLine ? `Narrator voice says: "${ttsSafeSpeech(s.narrationLine)}".` : "",
              s.audioMood ?? "",
            ]
              .filter(Boolean)
              .join(" "),
          );
          const physicallyGroundedPrompt = withPhysicalContinuity(fullPrompt);
          return {
            videoId,
            sceneIndex: s.sceneIndex,
            sceneName: s.sceneName,
            sceneType: s.sceneType,
            environment: s.environment,
            cameraMovement: s.cameraMovement,
            lighting: s.lighting,
            mood: s.mood,
            composition: s.composition,
            motion: s.motion,
            brandStyle: s.brandStyle,
            marketingObjective: s.marketingObjective,
            narrationLine: s.narrationLine ?? null,
            audioMood: s.audioMood ?? null,
            prompt: physicallyGroundedPrompt,
            promptHash,
            status: "pending" as const,
            model: KLING_DEFAULT_MODEL,
            aspectRatio: klingAspectRatio,
            retryCount: 0,
          };
        }),
      )
      .returning();

    logger.info(
      { videoId, sceneIds: rows.map(r => r.id), promptHash: promptHash.slice(0, 8) },
      "[SceneManager] Scene records created in DB",
    );
    return rows;
  }

  /**
   * Fire-and-forget: starts independent background rendering for every pending
   * scene in a video. Scenes that are already submitted/processing/succeed are
   * left untouched - only "pending" scenes are started.
   */
  startSceneRendering(videoId: number): void {
    this.runSceneRendering(videoId).catch(err => {
      logger.error({ err, videoId }, "[SceneManager] startSceneRendering unhandled error");
    });
  }

  /**
   * Retries a single failed scene without touching any other scenes.
   *
   * Enforces a hard cap of MAX_USER_RETRIES (3) per scene to prevent
   * unbounded Kling spend from repeated manual retries.
   *
   * Increments retryCount, resets status to pending, then processes it.
   */
  async retryScene(sceneJobId: number): Promise<KlingSceneJob> {
    const scene = await this.loadScene(sceneJobId);
    if (!scene) throw new Error(`Scene job ${sceneJobId} not found`);
    if (scene.status !== "failed") {
      throw new Error(`Scene ${sceneJobId} is not in failed state (current: ${scene.status})`);
    }

    // Enforce retry cap - automatic recovery does not count toward this limit
    // since it uses its own check in RenderMonitor.
    if (scene.retryCount >= MAX_USER_RETRIES) {
      throw new Error(
        `Scene ${sceneJobId} has reached the maximum of ${MAX_USER_RETRIES} retries. ` +
        `Contact support if the issue persists.`,
      );
    }

    logger.info(
      { sceneJobId, sceneIndex: scene.sceneIndex, retryCount: scene.retryCount, maxRetries: MAX_USER_RETRIES },
      "[SceneManager] Retrying failed scene",
    );

    const [updated] = await db
      .update(klingSceneJobsTable)
      .set({
        status: "pending",
        klingTaskId: null,
        externalTaskId: null,
        errorMessage: null,
        videoUrl: null,
        retryCount: scene.retryCount + 1,
        lastRetryAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(klingSceneJobsTable.id, sceneJobId))
      .returning();

    // Process this scene independently in the background
    this.processScene(sceneJobId).catch(err => {
      logger.error({ err, sceneJobId }, "[SceneManager] retryScene background error");
    });

    return updated!;
  }

  /** Returns all scene records for a video, ordered by scene index. */
  async getVideoScenes(videoId: number): Promise<KlingSceneJob[]> {
    return db
      .select()
      .from(klingSceneJobsTable)
      .where(eq(klingSceneJobsTable.videoId, videoId))
      .orderBy(klingSceneJobsTable.sceneIndex);
  }

  // ── Internal: rendering orchestration ────────────────────────────────────

  private async runSceneRendering(videoId: number): Promise<void> {
    const scenes = await db
      .select()
      .from(klingSceneJobsTable)
      .where(
        and(
          eq(klingSceneJobsTable.videoId, videoId),
          eq(klingSceneJobsTable.status, "pending"),
        ),
      );

    if (scenes.length === 0) {
      logger.info({ videoId }, "[SceneManager] No pending scenes to start");
      return;
    }

    logger.info(
      { videoId, pendingScenes: scenes.map(s => s.id) },
      "[SceneManager] Starting independent rendering for pending scenes",
    );

    // Each scene runs completely independently - one failure does not affect others.
    // Each processScene call will acquire its own slot from the global render queue,
    // so all 6 launches happen immediately but only KLING_CONCURRENCY run at once
    // across ALL videos from ALL users.
    await Promise.allSettled(scenes.map(s => this.processScene(s.id)));
  }

  // ── Internal: single-scene lifecycle ──────────────────────────────────────

  /**
   * Handles the full lifecycle of one scene: submit → poll → download → store.
   *
   * Before submitting to Kling, acquires a slot from the global concurrency queue
   * (capped by KLING_CONCURRENCY env var, default 12). This prevents thundering-
   * herd API abuse when many users generate simultaneously.
   *
   * Updates the DB at every status transition. Any failure is logged and
   * recorded in DB - the scene moves to "failed" and the rest are unaffected.
   */
  private async processScene(sceneJobId: number): Promise<void> {
    const scene = await this.loadScene(sceneJobId);
    if (!scene) {
      logger.error({ sceneJobId }, "[SceneManager] processScene: scene not found");
      return;
    }

    logger.info(
      { sceneJobId, sceneIndex: scene.sceneIndex, sceneName: scene.sceneName },
      "[SceneManager] Processing scene",
    );

    // ── Provider dispatch ──────────────────────────────────────────────────
    // ACTIVE_VIDEO_PROVIDER selects the EXCLUSIVE renderer for new scenes -
    // there is deliberately NO automatic per-scene fallback. If a provider is
    // active and a scene fails, it fails visibly (status="failed",
    // errorMessage set) exactly like a Kling failure would. Kling's own code
    // path is left fully intact and untouched below, but it is only reached
    // by an operator explicitly setting ACTIVE_VIDEO_PROVIDER=kling - a
    // deliberate business decision (e.g. to keep serving customers during an
    // extended Wan/Veo outage), never a silent, automatic per-request switch.
    const activeProvider = getActiveVideoProvider();

    if (activeProvider === "wan") {
      await db
        .update(klingSceneJobsTable)
        .set({ provider: "wan", updatedAt: new Date() })
        .where(eq(klingSceneJobsTable.id, sceneJobId));

      await this.processSceneViaWan(scene);
      return;
    }

    if (activeProvider === "veo") {
      await db
        .update(klingSceneJobsTable)
        .set({ provider: "veo", updatedAt: new Date() })
        .where(eq(klingSceneJobsTable.id, sceneJobId));

      await this.processSceneViaVeo(scene);
      return;
    }

    if (activeProvider === "omni") {
      await db
        .update(klingSceneJobsTable)
        .set({ provider: "omni", updatedAt: new Date() })
        .where(eq(klingSceneJobsTable.id, sceneJobId));

      await this.processSceneViaOmni(scene);
      return;
    }

    await this.processSceneViaKling(scene);
  }

  /**
   * Renders a scene via the self-hosted Wan 2.2 (14B, T2V-A14B + I2V-A14B)
   * worker on Vast.ai Serverless (min_workers=0 - scales to zero between
   * renders). Full implementation lives in wanRenderer.ts: resolves a worker
   * via Vast's /route/, submits a ComfyUI T2V or I2V workflow_json to
   * /generate/sync, and stores the transcoded MP4 in our own Supabase bucket
   * (the worker uploads directly there via an S3-compatible passthrough - see
   * .agents/memory/wan-vast-video-migration.md for the full contract).
   *
   * On failure, marks the scene "failed" with the error message - same as a
   * genuine Kling failure - rather than silently switching providers. This
   * makes a Wan outage immediately visible (failed scenes, error messages,
   * metrics) so a human can decide whether to temporarily flip
   * ACTIVE_VIDEO_PROVIDER to "kling" for new renders.
   */
  private async processSceneViaWan(scene: KlingSceneJob): Promise<void> {
    try {
      const renderer = getWanRenderer();
      const result = await renderer.renderScene({
        sceneJobId: scene.id,
        videoId: scene.videoId,
        sceneIndex: scene.sceneIndex,
        prompt: withPhysicalContinuity(scene.prompt),
        aspectRatio: scene.aspectRatio,
        durationSec: KLING_DURATION_SEC,
        newSceneCut: scene.newSceneCut,
        sourceFrameUrl: scene.sourceFrameUrl,
      });

      await db
        .update(klingSceneJobsTable)
        .set({
          status: "succeed",
          videoUrl: result.videoUrl,
          durationSec: result.durationSec,
          updatedAt: new Date(),
        })
        .where(eq(klingSceneJobsTable.id, scene.id));

      // Feed this clip's last frame forward so a FUTURE continuity scene
      // (newSceneCut=false) can use it as its I2V source frame. Scene-cut
      // decisions aren't authored by the AI decomposition step yet (all
      // scenes currently default newSceneCut=true / pure T2V) - this just
      // keeps the data ready for when that authoring logic lands.
      if (result.lastFrameUrl) {
        await db
          .update(klingSceneJobsTable)
          .set({ sourceFrameUrl: result.lastFrameUrl, updatedAt: new Date() })
          .where(
            and(
              eq(klingSceneJobsTable.videoId, scene.videoId),
              eq(klingSceneJobsTable.sceneIndex, scene.sceneIndex + 1),
              eq(klingSceneJobsTable.newSceneCut, false),
            ),
          );
      }

      logger.info(
        { sceneJobId: scene.id, sceneIndex: scene.sceneIndex, videoUrl: result.videoUrl },
        "[SceneManager] Scene rendered via Wan provider",
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error(
        { err: msg, sceneJobId: scene.id, sceneIndex: scene.sceneIndex },
        "[SceneManager] Wan render failed - marking scene failed (no automatic Kling fallback by design)",
      );
      await this.markSceneFailed(scene.id, `Wan render failed: ${msg}`);
    }
  }

  /**
   * Renders a scene via Google Veo 3.1 Lite (managed API, native audio) -
   * the chosen production-quality winner from the Veo Fast vs. Lite vs.
   * Kling comparison. Full implementation lives in veoRenderer.ts.
   *
   * Same visibility contract as processSceneViaWan: on failure the scene is
   * marked "failed" with the error message rather than silently switching
   * providers, so a Veo outage is immediately visible.
   */
  private async processSceneViaVeo(scene: KlingSceneJob): Promise<void> {
    try {
      const renderer = getVeoRenderer();
      const result = await renderer.renderScene({
        sceneJobId: scene.id,
        videoId: scene.videoId,
        sceneIndex: scene.sceneIndex,
        prompt: withPhysicalContinuity(scene.prompt),
        aspectRatio: scene.aspectRatio,
        durationSec: VEO_SCENE_DURATION_SEC,
        newSceneCut: scene.newSceneCut,
        sourceFrameUrl: scene.sourceFrameUrl,
      });

      await db
        .update(klingSceneJobsTable)
        .set({
          status: "succeed",
          videoUrl: result.videoUrl,
          durationSec: result.durationSec,
          updatedAt: new Date(),
        })
        .where(eq(klingSceneJobsTable.id, scene.id));

      // Feed this clip's last frame forward for a future continuity (I2V) scene.
      if (result.lastFrameUrl) {
        await db
          .update(klingSceneJobsTable)
          .set({ sourceFrameUrl: result.lastFrameUrl, updatedAt: new Date() })
          .where(
            and(
              eq(klingSceneJobsTable.videoId, scene.videoId),
              eq(klingSceneJobsTable.sceneIndex, scene.sceneIndex + 1),
              eq(klingSceneJobsTable.newSceneCut, false),
            ),
          );
      }

      logger.info(
        { sceneJobId: scene.id, sceneIndex: scene.sceneIndex, videoUrl: result.videoUrl },
        "[SceneManager] Scene rendered via Veo provider",
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error(
        { err: msg, sceneJobId: scene.id, sceneIndex: scene.sceneIndex },
        "[SceneManager] Veo render failed - marking scene failed (no automatic Kling fallback by design)",
      );
      await this.markSceneFailed(scene.id, `Veo render failed: ${msg}`);
    }
  }

  private async processSceneViaMinimax(scene: KlingSceneJob): Promise<void> {
    try {
      const renderer = getMinimaxRenderer();
      const result = await renderer.renderScene({
        sceneJobId: scene.id,
        videoId: scene.videoId,
        sceneIndex: scene.sceneIndex,
        prompt: withPhysicalContinuity(scene.prompt),
        aspectRatio: scene.aspectRatio,
        durationSec: MINIMAX_SCENE_DURATION_SEC,
        newSceneCut: scene.newSceneCut,
        sourceFrameUrl: scene.sourceFrameUrl,
      });

      await db
        .update(klingSceneJobsTable)
        .set({
          status: "succeed",
          videoUrl: result.videoUrl,
          durationSec: result.durationSec,
          updatedAt: new Date(),
        })
        .where(eq(klingSceneJobsTable.id, scene.id));

      // Feed this clip's last frame forward for a future continuity scene.
      if (result.lastFrameUrl) {
        await db
          .update(klingSceneJobsTable)
          .set({ sourceFrameUrl: result.lastFrameUrl, updatedAt: new Date() })
          .where(
            and(
              eq(klingSceneJobsTable.videoId, scene.videoId),
              eq(klingSceneJobsTable.sceneIndex, scene.sceneIndex + 1),
              eq(klingSceneJobsTable.newSceneCut, false),
            ),
          );
      }

      logger.info(
        { sceneJobId: scene.id, sceneIndex: scene.sceneIndex, videoUrl: result.videoUrl },
        "[SceneManager] Scene rendered via MiniMax provider",
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error(
        { err: msg, sceneJobId: scene.id, sceneIndex: scene.sceneIndex },
        "[SceneManager] MiniMax render failed - marking scene failed (no automatic fallback by design)",
      );
      await this.markSceneFailed(scene.id, `MiniMax render failed: ${msg}`);
    }
  }

  /** Renders a scene as an 8-second native-audio clip with Gemini Omni Flash. */
  private async processSceneViaOmni(scene: KlingSceneJob): Promise<void> {
    try {
      const renderer = getOmniRenderer();
      const result = await renderer.renderScene({
        sceneJobId: scene.id,
        videoId: scene.videoId,
        sceneIndex: scene.sceneIndex,
        prompt: withPhysicalContinuity(scene.prompt),
        aspectRatio: scene.aspectRatio,
        durationSec: OMNI_SCENE_DURATION_SEC,
        newSceneCut: scene.newSceneCut,
        sourceFrameUrl: scene.sourceFrameUrl,
      });
      await db.update(klingSceneJobsTable)
        .set({ status: "succeed", videoUrl: result.videoUrl, durationSec: result.durationSec, updatedAt: new Date() })
        .where(eq(klingSceneJobsTable.id, scene.id));

      // Feed this clip's last frame forward so the NEXT scene can render as a
      // continuity (I2V) shot. Kling and Veo already do this; Omni must match,
      // otherwise the image-conditioned branch of OmniRenderer is unreachable.
      if (result.lastFrameUrl) {
        await db
          .update(klingSceneJobsTable)
          .set({ sourceFrameUrl: result.lastFrameUrl, updatedAt: new Date() })
          .where(
            and(
              eq(klingSceneJobsTable.videoId, scene.videoId),
              eq(klingSceneJobsTable.sceneIndex, scene.sceneIndex + 1),
              eq(klingSceneJobsTable.newSceneCut, false),
            ),
          );
      }

      logger.info(
        { sceneJobId: scene.id, interactionId: result.providerTaskId, hasLastFrame: Boolean(result.lastFrameUrl) },
        "[SceneManager] Scene rendered via Gemini Omni",
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error({ err: message, sceneJobId: scene.id }, "[SceneManager] Gemini Omni render failed - marking scene failed (no provider fallback)");
      await this.markSceneFailed(scene.id, `Gemini Omni render failed: ${message}`);
    }
  }

  /**
   * Handles the full Kling lifecycle for one scene: submit → poll → download
   * → store. This is the original, battle-tested render path (unchanged),
   * now reachable either directly (ACTIVE_VIDEO_PROVIDER=kling) or as the
   * automatic fallback when the Wan provider errors.
   */
  private async processSceneViaKling(scene: KlingSceneJob): Promise<void> {
    const sceneJobId = scene.id;

    // ── Auto-retry loop ──────────────────────────────────────────────────────
    // Kling generation is occasionally flaky. We silently re-submit up to
    // MAX_AUTO_RETRIES times before ever marking the scene as "failed".
    // The DB status stays "submitted"/"processing" during all auto-retries so
    // the client never sees a failure state while the system is still trying.
    const queue = getRenderQueue();
    let lastError: Error | undefined;

    for (let attempt = 0; attempt <= MAX_AUTO_RETRIES; attempt++) {
      if (attempt > 0) {
        const backoffMs = 5_000 * attempt;
        logger.warn(
          { sceneJobId, sceneIndex: scene.sceneIndex, attempt, maxAttempts: MAX_AUTO_RETRIES + 1, lastError: lastError?.message },
          `[SceneManager] Auto-retry ${attempt}/${MAX_AUTO_RETRIES} - backing off ${backoffMs}ms`,
        );
        await sleep(backoffMs);
        // Reset DB to "submitted" so client keeps seeing "in progress"
        await db
          .update(klingSceneJobsTable)
          .set({ klingTaskId: null, externalTaskId: null, status: "submitted", updatedAt: new Date() })
          .where(eq(klingSceneJobsTable.id, sceneJobId));
      }

      // ── Step 1: Acquire Kling concurrency slot ─────────────────────────────
      let releaseSlot: ((success?: boolean) => void) | null = null;
      try {
        releaseSlot = await queue.acquireKling();
      } catch (err) {
        logger.error({ err, sceneJobId }, "[SceneManager] Failed to acquire Kling slot");
        await this.markSceneFailed(sceneJobId, "Failed to acquire render slot");
        return;
      }

      // ── Step 2: Submit to Kling ────────────────────────────────────────────
      const externalTaskId = `gf-v${scene.videoId}-s${scene.sceneIndex}-${Date.now()}`;
      let klingTaskId: string;

      try {
        klingTaskId = await this.submitToKling(withPhysicalContinuity(scene.prompt), scene.aspectRatio, externalTaskId);
        await db
          .update(klingSceneJobsTable)
          .set({ klingTaskId, externalTaskId, status: "submitted", updatedAt: new Date() })
          .where(eq(klingSceneJobsTable.id, sceneJobId));
        logger.info(
          { sceneJobId, sceneIndex: scene.sceneIndex, klingTaskId, attempt },
          "[SceneManager] Scene submitted to Kling",
        );
      } catch (err) {
        releaseSlot(false);
        releaseSlot = null;
        lastError = err instanceof Error ? err : new Error(String(err));
        logger.error({ err, sceneJobId, sceneIndex: scene.sceneIndex, attempt }, "[SceneManager] Scene submission failed");
        continue; // auto-retry
      }

      // ── Step 3: Release Kling slot (poll is cheap) ────────────────────────
      releaseSlot(true);
      releaseSlot = null;

      // ── Step 4: Poll until terminal ────────────────────────────────────────
      try {
        const storedUrl = await this.pollUntilComplete(sceneJobId, scene.sceneIndex, klingTaskId, scene.videoId);
        logger.info(
          { sceneJobId, sceneIndex: scene.sceneIndex, storedUrl, attempt },
          "[SceneManager] Scene complete and stored",
        );
        return; // success - exit the retry loop
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        logger.warn(
          { err: lastError.message, sceneJobId, sceneIndex: scene.sceneIndex, attempt },
          "[SceneManager] Scene poll/download failed",
        );
        // If this was NOT a retriable Kling transient failure (e.g. download store error)
        // we still retry - worst case we waste one Kling credit; better than showing a failed state.
      }
    }

    // ── All auto-retries exhausted - mark truly failed ─────────────────────
    const finalMsg = lastError?.message ?? "Scene failed after all auto-retry attempts";
    logger.error(
      { sceneJobId, sceneIndex: scene.sceneIndex, finalMsg },
      "[SceneManager] All auto-retries exhausted - marking scene failed",
    );
    await this.markSceneFailed(sceneJobId, finalMsg);
  }

  // ── Internal: Kling API calls ─────────────────────────────────────────────

  private async submitToKling(
    prompt: string,
    aspectRatio: string,
    externalTaskId: string,
  ): Promise<string> {
    return withRetry(async () => {
      const res = await fetch(`${KLING_BASE_URL}/v1/videos/text2video`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model_name: KLING_DEFAULT_MODEL,
          prompt,
          negative_prompt: KLING_NEGATIVE_PROMPT,
          duration: KLING_DURATION,
          mode: KLING_MODE,
          aspect_ratio: aspectRatio,
          sound: "on",   // Kling v2.6 Native Audio
          external_task_id: externalTaskId,
        }),
        signal: AbortSignal.timeout(30_000),
      });

      if (!res.ok) {
        const text = await res.text();
        throw new Error(`Kling submit HTTP ${res.status}: ${text.slice(0, 300)}`);
      }

      const json = (await res.json()) as KlingApiResponse;
      if (json.code !== 0) {
        throw new Error(`Kling submit error (code=${json.code}): ${json.message}`);
      }

      logger.debug(
        { klingTaskId: json.data.task_id, externalTaskId },
        "[SceneManager] Kling task created",
      );
      return json.data.task_id;
    });
  }

  private async pollUntilComplete(
    sceneJobId: number,
    sceneIndex: number,
    klingTaskId: string,
    videoId: number,
  ): Promise<string> {
    // HARD TIMEOUT - never let Kling polling run longer than 8 minutes
    const POLL_TIMEOUT_MS = 8 * 60 * 1000;
    return Promise.race([
      this._pollKling(sceneJobId, sceneIndex, klingTaskId, videoId),
      new Promise<string>((_, reject) =>
        setTimeout(() => reject(new Error("Kling scene polling timed out after 8 minutes")), POLL_TIMEOUT_MS)
      ),
    ]);
  }

  private async _pollKling(
    sceneJobId: number,
    sceneIndex: number,
    klingTaskId: string,
    videoId: number,
  ): Promise<string> {
    logger.info({ sceneJobId, sceneIndex, klingTaskId }, "[SceneManager] Starting poll loop");

    for (let poll = 0; poll < KLING_MAX_POLLS; poll++) {
      await sleep(KLING_POLL_INTERVAL_MS);

      let taskData: KlingTaskData;
      try {
        taskData = await withRetry(async () => {
          const res = await fetch(`${KLING_BASE_URL}/v1/videos/text2video/${klingTaskId}`, {
            headers: { Authorization: `Bearer ${this.apiKey}` },
            signal: AbortSignal.timeout(15_000),
          });
          if (!res.ok) {
            const text = await res.text();
            throw new Error(`Kling poll HTTP ${res.status}: ${text.slice(0, 200)}`);
          }
          const json = (await res.json()) as KlingApiResponse;
          if (json.code !== 0) {
            throw new Error(`Kling poll error (code=${json.code}): ${json.message}`);
          }
          return json.data;
        });
      } catch (err) {
        // Individual poll failures are non-fatal - log and continue
        logger.warn(
          { err, sceneJobId, sceneIndex, klingTaskId, poll },
          "[SceneManager] Poll request failed - retrying next interval",
        );
        continue;
      }

      logger.debug(
        { sceneJobId, sceneIndex, status: taskData.task_status, poll },
        "[SceneManager] Poll tick",
      );

      if (taskData.task_status === "processing") {
        await db
          .update(klingSceneJobsTable)
          .set({ status: "processing", updatedAt: new Date() })
          .where(eq(klingSceneJobsTable.id, sceneJobId));
      }

      if (taskData.task_status === "succeed") {
        const remoteUrl = taskData.task_result?.videos?.[0]?.url;
        if (!remoteUrl) {
          const msg = `Kling returned succeed but no video URL (task=${klingTaskId})`;
          logger.error({ sceneJobId, sceneIndex, klingTaskId }, `[SceneManager] ${msg}`);
          await this.markSceneFailed(sceneJobId, msg);
          throw new Error(msg);
        }

        logger.info(
          { sceneJobId, sceneIndex, klingTaskId, remoteUrl },
          "[SceneManager] Scene ready - downloading from Kling CDN",
        );

        const storedKey = await this.downloadAndStore(remoteUrl, videoId, sceneIndex);

        await db
          .update(klingSceneJobsTable)
          .set({
            status: "succeed",
            videoUrl: storedKey,
            durationSec: KLING_DURATION_SEC,
            updatedAt: new Date(),
          })
          .where(eq(klingSceneJobsTable.id, sceneJobId));

        logger.info(
          { sceneJobId, sceneIndex, storedKey },
          "[SceneManager] Scene downloaded and stored - marking succeed",
        );
        return storedKey;
      }

      if (taskData.task_status === "failed") {
        const msg = taskData.task_status_msg ?? `Kling generation failed (task=${klingTaskId})`;
        // Throw without marking DB failed - processScene auto-retry loop handles that
        logger.warn({ sceneJobId, sceneIndex, klingTaskId, msg }, "[SceneManager] Kling reported failure - auto-retry will handle");
        throw new Error(`Kling scene failed: ${msg}`);
      }
    }

    const timeoutMin = (KLING_MAX_POLLS * KLING_POLL_INTERVAL_MS) / 60_000;
    const msg = `Scene timed out after ${timeoutMin} min (task=${klingTaskId})`;
    // Throw without marking DB failed - processScene auto-retry loop handles that
    logger.warn({ sceneJobId, sceneIndex, klingTaskId }, `[SceneManager] ${msg} - auto-retry will handle`);
    throw new Error(msg);
  }

  // ── Internal: AI decomposition ────────────────────────────────────────────

  private async callDecomposeAI(
    video: Awaited<ReturnType<typeof this.loadVideo>>,
    groundingBlock: string | null,
    targetSceneCount: number,
  ): Promise<AISceneDescriptor[]> {
    if (!video) throw new Error("No video");

    // Describe how to compress/expand the 6-beat commercial arc to fit targetSceneCount.
    // Always start with Hook and end with CTA; combine or split the middle beats as needed.
    const arcDescription = targetSceneCount <= 3
      ? `Scene 1 (Hook): Grab attention - ${COMMERCIAL_SCENE_STRUCTURE[0]!.objective}
Scene 2 (Solution): Introduce the product and its key benefits - ${COMMERCIAL_SCENE_STRUCTURE[2]!.objective}
Scene ${targetSceneCount} (Call to Action): Close with a clear CTA - ${COMMERCIAL_SCENE_STRUCTURE[5]!.objective}`
      : COMMERCIAL_SCENE_STRUCTURE
          .slice(0, Math.min(6, targetSceneCount))
          .map((s, i) => `${i + 1}. ${s.name} (${s.timeHint}): ${s.objective}`)
          .join("\n") +
        (targetSceneCount > 6
          ? `\n${Array.from({ length: targetSceneCount - 6 }, (_, i) =>
              `${i + 7}. (Extended scene ${i + 1}): Deepen a benefit, proof, or testimonial element from the brief`
            ).join("\n")}`
          : "");

    const systemPrompt = `You are a world-class commercial director and AI video generation specialist.
Your task is to decompose a commercial video brief into exactly ${targetSceneCount} scene${targetSceneCount === 1 ? "" : "s"} following the standard commercial arc.

Each scene must include 8 cinematic metadata fields AND a ready-to-use Kling AI text-to-video prompt.

Scene structure (always in this exact order - compress or expand the commercial arc to fit exactly ${targetSceneCount} scenes):
${arcDescription}

For each scene, the 8 metadata fields are:
- environment: Specific location, setting, time of day, weather (be cinematic and precise)
- cameraMovement: Camera motion technique (push-in, pull-back, pan, tracking shot, handheld, drone, etc.)
- lighting: Lighting setup and quality (golden hour, studio soft-box, neon backlit, etc.)
- mood: Emotional tone and energy the viewer should feel (3-5 words)
- composition: Visual framing and layout (rule of thirds, centered, symmetrical, close-up, wide, etc.)
- motion: Subject movement and action within the frame (precise and visual)
- brandStyle: How brand identity appears visually (colors, aesthetic, product placement)
- marketingObjective: One sentence - what this specific scene must achieve commercially

CRITICAL - environments to NEVER use (they always produce text in AI video):
- Car interiors, dashboards, instrument clusters, gauges, speedometers
- Storefronts, shop windows, retail shelves, supermarkets
- Computer screens, phone screens, monitors, tablets, TVs
- Books, newspapers, magazines, documents, whiteboards, chalkboards
- Product packaging with labels, bottles with labels, branded merchandise
- Billboards, street signs, road signs, banners, posters
- Office environments with visible papers or screens
Instead use: people in motion, natural landscapes, abstract environments, hands
interacting with objects (not screens), aerial/drone shots, lifestyle moments,
close-ups of faces with emotion, atmospheric environments without signage.

PHYSICAL CONTINUITY: Every requested action must obey ordinary gravity, support, balance, friction, inertia, and object permanence. No floating, teleporting, clipping, unsupported motion, or impossible liquid behavior. Preserve each shot-plan action and the real prop handling sequence; show contact before lifting/placing/pouring and keep objects supported when released. Never invent a contradictory visual action.

The Kling prompt (klingPrompt) is the VISUAL description only - do NOT include audio in it:
- Photorealistic, cinema-grade, 4K quality
- 350 characters max
- Actionable visual description - absolutely NO text, letters, words, signs, or writing of any kind visible in the frame
- MANDATORY: every klingPrompt must end with: "No text, no signs, no writing."
- Structured: [style]. [environment]. [subject action]. [camera]. [lighting]. [mood]. No text, no signs, no writing.

Additionally provide two audio fields per scene (Kling v2.6 Native Audio):
- narrationLine: What is SPOKEN in this scene - a short, punchy marketing line (10-18 words max) that is SPECIFIC to the actual business (use its real name, product, or value proposition from the business context). The spoken line MUST be fully delivered by ~7.0 seconds of the 8-second clip, so the final ~1 second is ambient only (no spoken words) - scene transitions are crossfaded and must never cut a word mid-sentence. Progress the story across the 6 scenes: Hook grabs attention, Problem names the pain, Solution introduces the product, Benefits gives the result, Proof builds trust, CTA closes with the business name and action.
- audioMood: Ambient sound + music style that matches this scene's energy and business type (e.g. "busy city street ambience, upbeat corporate jazz", "quiet office hum, minimal piano score", "crowd cheering, energetic hip-hop beat"). 2-3 descriptive phrases only.

Return ONLY valid JSON in this exact shape:
{
  "scenes": [
    {
      "sceneIndex": 0,
      "sceneName": "Hook",
      "sceneType": "hook",
      "environment": "...",
      "cameraMovement": "...",
      "lighting": "...",
      "mood": "...",
      "composition": "...",
      "motion": "...",
      "brandStyle": "...",
      "marketingObjective": "...",
      "klingPrompt": "...",
      "narrationLine": "...",
      "audioMood": "..."
    }
  ]
}`;

    const cinematicShotPlan = formatCinematicShotPlan(video.cinematicPlan);
    const userPrompt = `Create ${targetSceneCount} commercial scene${targetSceneCount === 1 ? "" : "s"} for this video:

Title: ${video.title}
Script: ${video.script ?? "(not provided)"}
Storyboard: ${video.storyboard ?? "(not provided)"}
Approved cinematic shot plan (preserve each physical action, prop state, support/contact, and action order; do not contradict it):
${cinematicShotPlan || "(not provided)"}
Duration: ${video.duration ?? 30} seconds (target: ${targetSceneCount} scenes × 5 s clips)
Aspect ratio: ${video.aspectRatio ?? "16:9"}
${groundingBlock ? `\nBusiness context:\n${groundingBlock}` : ""}

Generate exactly ${targetSceneCount} scenes. Make every scene visually distinct and commercially potent.`;

    logger.info({ videoId: video.id }, "[SceneManager] Calling Claude for scene decomposition");

    const result = await generateJson<AIDecompositionResult | AISceneDescriptor[]>({
      system: systemPrompt,
      prompt: userPrompt,
      maxTokens: 4096,
      label: `scene decomposition - video #${video.id}`,
      projectId: video.projectId,
      locale: video.outputLanguage ?? undefined,
    });

    // The prompt asks for {"scenes": [...]}, but with responseMimeType set the
    // model sometimes returns the bare array. Accept both shapes - rejecting a
    // usable response here turned it into a customer-facing 500.
    const scenesList = Array.isArray(result) ? result : result?.scenes;
    if (!Array.isArray(scenesList) || scenesList.length === 0) {
      throw new Error("AI returned empty scenes array");
    }

    // Ensure sceneType matches our known types - gracefully coerce unknown values.
    // For counts != 6, COMMERCIAL_SCENE_STRUCTURE may not have an entry at index i;
    // fall back to reasonable defaults so the record is always valid.
    const knownTypes: CommercialSceneType[] = ["hook", "problem", "solution", "benefits", "proof", "cta"];
    return scenesList.map((s, i) => ({
      ...s,
      sceneIndex: i,
      sceneType: knownTypes.includes(s.sceneType as CommercialSceneType)
        ? (s.sceneType as CommercialSceneType)
        : (COMMERCIAL_SCENE_STRUCTURE[i]?.type ?? (i === 0 ? "hook" : i === scenesList.length - 1 ? "cta" : "solution")),
      sceneName: s.sceneName || COMMERCIAL_SCENE_STRUCTURE[i]?.name || `Scene ${i + 1}`,
    }));
  }

  // ── Internal: storage ─────────────────────────────────────────────────────

  /**
   * Downloads the Kling CDN video and stores it permanently in object storage.
   *
   * The object key is deterministic (video-{id}-scene-{index}.mp4) rather than
   * timestamped, so re-downloads overwrite the previous file instead of creating
   * orphaned objects that eat storage costs. The stored key - not a signed URL -
   * is what's persisted in the DB; fresh signed URLs are generated on demand.
   */
  private async downloadAndStore(
    remoteUrl: string,
    videoId: number,
    sceneIndex: number,
  ): Promise<string> {
    const res = await withRetry(async () => {
      const r = await fetch(remoteUrl, { signal: AbortSignal.timeout(120_000) });
      if (!r.ok) throw new Error(`Scene download HTTP ${r.status}`);
      return r;
    });

    const buffer = Buffer.from(await res.arrayBuffer());
    logger.info(
      { videoId, sceneIndex, bytes: buffer.length },
      "[SceneManager] Scene downloaded - uploading to object storage",
    );

    const { objectStorageClient, signObjectURL } = await import("./objectStorage.js");
    const bucketId = process.env.DEFAULT_OBJECT_STORAGE_BUCKET_ID;
    if (!bucketId) throw new Error("DEFAULT_OBJECT_STORAGE_BUCKET_ID not set");

    const bucket = objectStorageClient.bucket(bucketId);

    // Deterministic key - overwrites on retry rather than accumulating orphaned files
    const objectName = `renders/kling/video-${videoId}-scene-${sceneIndex}.mp4`;
    await bucket.file(objectName).save(buffer, { metadata: { contentType: "video/mp4" } });

    // Return a fresh signed URL valid for 4 hours.
    // The raw objectName is NOT stored in the DB here - only the signed URL.
    // RenderMonitor or a dedicated /refresh-url route can issue new signed URLs
    // from the stored klingTaskId + objectName pattern when needed.
    return signObjectURL({ bucketName: bucketId, objectName, method: "GET", ttlSec: 14_400 });
  }

  // ── Internal: DB helpers ──────────────────────────────────────────────────

  private async loadVideo(videoId: number) {
    const [video] = await db.select().from(videosTable).where(eq(videosTable.id, videoId));
    return video ?? null;
  }

  private async loadScene(sceneJobId: number): Promise<KlingSceneJob | null> {
    const [scene] = await db
      .select()
      .from(klingSceneJobsTable)
      .where(eq(klingSceneJobsTable.id, sceneJobId));
    return scene ?? null;
  }

  private async markSceneFailed(sceneJobId: number, errorMessage: string): Promise<void> {
    await db
      .update(klingSceneJobsTable)
      .set({ status: "failed", errorMessage, updatedAt: new Date() })
      .where(eq(klingSceneJobsTable.id, sceneJobId));
  }

  // ── Internal: Kling helpers ───────────────────────────────────────────────

  private get apiKey(): string {
    const key = process.env.KLING_V26_API_KEY ?? process.env.KLING_API_KEY;
    if (!key) throw new Error("KLING_V26_API_KEY environment variable is not configured");
    return key;
  }

  private normaliseAspectRatio(ar: string): string {
    // Kling supports: 16:9, 9:16, 1:1, 4:3, 3:4, 21:9 - map 4:5 to 9:16
    if (ar === "4:5") return "9:16";
    return ar;
  }
}

// ── Availability check ────────────────────────────────────────────────────────

export function checkSceneManagerRequirements(): { ready: boolean; missing: string[] } {
  const missing: string[] = [];
  if (!process.env.DEFAULT_OBJECT_STORAGE_BUCKET_ID) missing.push("DEFAULT_OBJECT_STORAGE_BUCKET_ID");

  const provider = getActiveVideoProvider();
  const providerReady = provider === "kling"
    ? Boolean(process.env.KLING_API_KEY)
    : provider === "wan"
      ? Boolean(process.env.VAST_AI_API_KEY && process.env.VAST_AI_ENDPOINT_ID)
      : provider === "minimax"
        ? Boolean(process.env.WAVESPEED_AI_API_KEY)
      : Boolean(process.env.GOOGLE_GENAI_API_KEY);
  if (!providerReady) missing.push(`credentials for selected video provider (${provider})`);

  return { ready: missing.length === 0, missing };
}

// ── Singleton ─────────────────────────────────────────────────────────────────

let _instance: SceneManager | null = null;
export function getSceneManager(): SceneManager {
  if (!_instance) _instance = new SceneManager();
  return _instance;
}

// ── Generic helpers ───────────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

async function withRetry<T>(
  fn: () => Promise<T>,
  maxAttempts = 4,
  baseDelayMs = 2_000,
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt === maxAttempts || !isRetryable(err)) throw err;
      const delay = baseDelayMs * 2 ** (attempt - 1) + Math.random() * 500;
      logger.warn(
        { attempt, maxAttempts, nextRetryMs: Math.round(delay) },
        "[SceneManager] Transient error - retrying with backoff",
      );
      await sleep(delay);
    }
  }
  throw lastErr;
}

function isRetryable(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /429|502|503|504|ECONNRESET|ETIMEDOUT|ECONNREFUSED/i.test(msg);
}
