import { Router } from "express";
import { db } from "@workspace/db";
import { videosTable, usersTable } from "@workspace/db";
import { eq, and, sql } from "drizzle-orm";
import { requireUserId, requireProjectOwnershipParam } from "../lib/authz.js";
import { signObjectURL } from "../lib/objectStorage.js";
import { GROK_STORAGE_REFERENCE_PREFIX } from "../lib/grokRenderer.js";
import { checkRenderRequirements, checkGrokRenderRequirements, startVideoRender, startVideoRefine, type RenderResolution, type AspectRatio } from "../lib/videoRenderPipeline.js";
import { getActiveVideoProvider } from "../lib/videoProviderConfig.js";
import { checkMinimaxRequirements } from "../lib/minimaxRenderer.js";
import { checkVideoSeconds, reserveVideoSeconds, deductRefineVideoSeconds } from "../lib/videoWallet.js";
import { grokBillableSeconds, GROK_EDIT_MAX_SOURCE_SECONDS } from "../lib/grokRequest.js";
import pino from "pino";
import { pipeReadableHandled } from "../lib/streamProxy.js";
import { normalizeEndCardOptions } from "../lib/endCard.js";

const router = Router();
const logger = pino({ name: "render.route" });

router.param("id", requireProjectOwnershipParam());

// Generic readiness check; never expose provider identity or production costs.
router.get("/video-render-capabilities", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const configured = (getActiveVideoProvider() === "minimax" ? checkMinimaxRequirements() : checkRenderRequirements()).ready;
  res.setHeader("Cache-Control", "no-store");
  res.json({ enabled: configured });
});

// ── Start a video render ──────────────────────────────────────────────────────
router.post("/projects/:id/videos/:videoId/render", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const projectId = parseInt(req.params.id, 10);
  const videoId = parseInt(req.params.videoId, 10);
  if (isNaN(projectId) || isNaN(videoId)) {
    res.status(400).json({ error: "Invalid project or video ID" });
    return;
  }

  // ACTIVE_VIDEO_PROVIDER selects the production model (minimax is the current
  // primary; kling remains the fallback for any unset/unknown value).
  const provider: "kling" | "minimax" = getActiveVideoProvider() === "minimax" ? "minimax" : "kling";

  const {
    resolution     = "1080p",
    aspectRatio    = "16:9",
    captionsEnabled = false,
    durationSec,
    endCard,
  } = req.body as {
    resolution?: RenderResolution;
    aspectRatio?: string;
    captionsEnabled?: boolean;
    durationSec?: number;
    endCard?: unknown;
  };
  const validResolutions: RenderResolution[] = ["1080p", "4k"];
  const validAspectRatios: AspectRatio[] = ["16:9", "9:16", "1:1", "4:5"];
  if (!validResolutions.includes(resolution)) {
    res.status(400).json({ error: `resolution must be one of: ${validResolutions.join(", ")}` });
    return;
  }
  if (!validAspectRatios.includes(aspectRatio as AspectRatio)) {
    res.status(400).json({ error: `aspectRatio must be one of: ${validAspectRatios.join(", ")}` });
    return;
  }
  if (durationSec !== undefined && (!Number.isInteger(durationSec) || durationSec < 1 || durationSec > 60)) {
    res.status(400).json({ error: "durationSec must be an integer from 1 to 60 seconds" });
    return;
  }

  const [video] = await db.select().from(videosTable).where(
    and(eq(videosTable.id, videoId), eq(videosTable.projectId, projectId))
  );
  if (!video) {
    res.status(404).json({ error: "Video not found" });
    return;
  }

  if (video.renderStatus === "queued" || video.renderStatus === "processing") {
    res.status(409).json({ error: "A render is already in progress for this video" });
    return;
  }

  // ── Branded end card, as configured in the studio ─────────────────────────
  // The render worker runs in a separate process and only sees the DB row, so
  // the studio's choices (on/off, copy overrides, duration) are persisted into
  // the cinematic plan, where endCardOptionsFromPlan() picks them up.
  if (endCard !== undefined) {
    const normalized = normalizeEndCardOptions(endCard);
    let plan: Record<string, unknown> = {};
    if (video.cinematicPlan) {
      try {
        const parsed: unknown = JSON.parse(video.cinematicPlan);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          plan = parsed as Record<string, unknown>;
        }
      } catch {
        // Malformed plan: still persist the end card choice on a clean object.
      }
    }
    plan.endCard = normalized;
    await db.update(videosTable).set({ cinematicPlan: JSON.stringify(plan) }).where(eq(videosTable.id, videoId));
    logger.info({ videoId, endCard: normalized }, "[render] end card options saved from studio");
  }

  const { ready, missing } = provider === "minimax" ? checkMinimaxRequirements() : checkRenderRequirements();
  if (!ready) {
    // Full detail (may reference internal vendors/infra) stays server-side only.
    logger.error({ missing }, "[render] Video rendering unavailable - missing configuration");
    res.status(503).json({
      error: "Video rendering is temporarily unavailable",
      message: "Please try again later or contact support if this persists.",
    });
    return;
  }

  // ── Video seconds wallet check ────────────────────────────────────────────
  const [user] = await db
    .select({ plan: usersTable.plan })
    .from(usersTable)
    .where(eq(usersTable.id, userId));

  const plan            = user?.plan ?? "trial";
  // Reserve the full requested runtime; Kling renders are assembled from 5s scenes.
  const selectedDuration = durationSec ?? video.duration ?? 15;
  const requiredSeconds = Math.min(60, Math.max(1, selectedDuration));

  const { allowed, balance, message } = await checkVideoSeconds(userId, plan, requiredSeconds);
  if (!allowed) {
    res.status(402).json({
      error:             "Insufficient video seconds",
      message:           message ?? "You do not have enough video seconds to render this video.",
      requiredSeconds,
      remainingSeconds:  balance.totalRemaining,
      monthlyRemaining:  balance.monthlySecondsRemaining,
      purchasedRemaining: balance.purchasedSecondsRemaining,
    });
    return;
  }

  // Atomic claim prevents concurrent submissions from starting two paid jobs.
  const claimed = await db.update(videosTable).set({
    renderStatus:       "queued",
    renderResolution:   resolution,
    aspectRatio,
    duration:           selectedDuration,
    captionsEnabled,
    renderError:        null,
    renderJobId:        null,
    renderCompletedAt:  null,
  }).where(and(
    eq(videosTable.id, videoId),
    sql`${videosTable.renderStatus} NOT IN ('queued', 'processing')`,
  )).returning({ id: videosTable.id });
  if (claimed.length === 0) {
    res.status(409).json({ error: "A render is already in progress for this video" });
    return;
  }

  const reserved = await reserveVideoSeconds(
    userId, requiredSeconds, videoId, projectId,
    `Kling video render reservation - "${video.title}"`,
    plan,
  );
  if (!reserved) {
    await db.update(videosTable).set({ renderStatus: "idle" }).where(and(
      eq(videosTable.id, videoId), eq(videosTable.renderStatus, "queued"),
    ));
    res.status(402).json({
      error: "Insufficient video seconds",
      message: "Your available video seconds were used by another generation. Refresh your balance and try again.",
      requiredSeconds,
    });
    return;
  }

  startVideoRender(videoId, resolution, aspectRatio as AspectRatio, captionsEnabled, provider);

  const [updated] = await db.select().from(videosTable).where(eq(videosTable.id, videoId));
  res.json(updated);
});

// ── Get render status ─────────────────────────────────────────────────────────
router.get("/projects/:id/videos/:videoId/render", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const projectId = parseInt(req.params.id, 10);
  const videoId   = parseInt(req.params.videoId, 10);

  const [video] = await db.select().from(videosTable).where(
    and(eq(videosTable.id, videoId), eq(videosTable.projectId, projectId))
  );

  if (!video) {
    res.status(404).json({ error: "Video not found" });
    return;
  }

  res.json({
    videoId:           video.id,
    renderStatus:      video.renderStatus,
    renderResolution:  video.renderResolution,
    renderStartedAt:   video.renderStartedAt,
    renderCompletedAt: video.renderCompletedAt,
    renderError:       video.renderError,
    videoUrl:          video.videoUrl?.startsWith(GROK_STORAGE_REFERENCE_PREFIX)
      ? `/api/projects/${projectId}/videos/${videoId}/media`
      : video.videoUrl,
    voiceoverUrl:      video.voiceoverUrl,
  });
});

// Authenticated stable media URL for Grok objects. Streaming through the API
// means the client URL remains valid after the short-lived S3 presign expires.
router.get("/projects/:id/videos/:videoId/media", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const projectId = Number.parseInt(req.params.id, 10);
  const videoId = Number.parseInt(req.params.videoId, 10);
  if (!Number.isInteger(projectId) || !Number.isInteger(videoId)) {
    res.status(400).json({ error: "Invalid project or video ID" });
    return;
  }
  const [video] = await db.select().from(videosTable).where(and(
    eq(videosTable.id, videoId), eq(videosTable.projectId, projectId),
  ));
  if (!video || video.renderStatus !== "complete" || !video.videoUrl?.startsWith(GROK_STORAGE_REFERENCE_PREFIX)) {
    res.status(404).json({ error: "Video not found" });
    return;
  }
  const storedRef = video.videoUrl.slice(GROK_STORAGE_REFERENCE_PREFIX.length);
  const slash = storedRef.indexOf("/");
  if (slash <= 0) { res.status(404).json({ error: "Video not found" }); return; }
  const bucket = decodeURIComponent(storedRef.slice(0, slash));
  const key = storedRef.slice(slash + 1).split("/").map(decodeURIComponent).join("/");
  const allowedPrefixes = [`commercial/grok/${videoId}/`, `commercial/minimax/${videoId}/`];
  if (bucket !== process.env.DEFAULT_OBJECT_STORAGE_BUCKET_ID || !allowedPrefixes.some(p => key.startsWith(p))) {
    res.status(404).json({ error: "Video not found" });
    return;
  }
  try {
    const url = await signObjectURL({ bucketName: bucket, objectName: key, method: "GET", ttlSec: 300 });
    const range = req.headers.range;
    const upstream = await fetch(url, { headers: range ? { range } : {}, signal: AbortSignal.timeout(30_000) });
    if (!upstream.ok && upstream.status !== 206) {
      res.status(upstream.status === 404 ? 404 : 502).json({ error: "Stored video is temporarily unavailable" });
      return;
    }
    res.status(upstream.status);
    for (const header of ["content-type", "content-length", "content-range", "accept-ranges", "etag", "last-modified"]) {
      const value = upstream.headers.get(header);
      if (value) res.setHeader(header, value);
    }
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Content-Disposition", 'inline; filename="growthforge-commercial.mp4"');
    if (upstream.body) {
      const { Readable } = await import("stream");
      const source = Readable.fromWeb(upstream.body as import("stream/web").ReadableStream);
      pipeReadableHandled(source, res, (error) => {
        logger.error({ err: error, projectId, videoId }, "Grok video body stream failed");
        if (res.destroyed) return;
        if (!res.headersSent) res.status(502).json({ error: "Stored video is temporarily unavailable" });
        else res.end();
      });
    } else res.end();
  } catch (error) {
    logger.error({ err: error, projectId, videoId }, "Grok video stream failed");
    if (!res.headersSent) res.status(502).json({ error: "Stored video is temporarily unavailable" });
    else res.end();
  }
});

// ── Cancel / reset a stuck or in-progress render ─────────────────────────────
router.delete("/projects/:id/videos/:videoId/render", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const projectId = parseInt(req.params.id, 10);
  const videoId   = parseInt(req.params.videoId, 10);

  if (isNaN(projectId) || isNaN(videoId)) {
    res.status(400).json({ error: "Invalid project or video ID" });
    return;
  }

  const [video] = await db.select().from(videosTable).where(
    and(eq(videosTable.id, videoId), eq(videosTable.projectId, projectId))
  );
  if (!video) {
    res.status(404).json({ error: "Video not found" });
    return;
  }

  if (video.renderStatus !== "queued" && video.renderStatus !== "processing") {
    res.status(409).json({ error: "No render in progress to cancel" });
    return;
  }

  await db.update(videosTable).set({
    renderStatus:      "failed",
    renderError:       "Render was cancelled.",
    renderCompletedAt: new Date(),
  }).where(eq(videosTable.id, videoId));

  const [updated] = await db.select().from(videosTable).where(eq(videosTable.id, videoId));
  res.json(updated);
});

// ── Refine a segment of a rendered video (xAI video editing) ─────────────────
// Edits only the chosen window (<=8.7s), then splices it back into the full
// video, so the customer is billed for the edited seconds only - not a re-render.
router.post("/projects/:id/videos/:videoId/refine", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const projectId = parseInt(req.params.id, 10);
  const videoId = parseInt(req.params.videoId, 10);
  if (isNaN(projectId) || isNaN(videoId)) { res.status(400).json({ error: "Invalid project or video ID" }); return; }

  const body = req.body as { startSec?: unknown; endSec?: unknown; instruction?: unknown } | undefined;
  const startSec = Number(body?.startSec);
  const endSec = Number(body?.endSec);
  const instruction = typeof body?.instruction === "string" ? body.instruction.trim() : "";

  const [video] = await db.select().from(videosTable).where(and(eq(videosTable.id, videoId), eq(videosTable.projectId, projectId)));
  if (!video) { res.status(404).json({ error: "Video not found" }); return; }
  if (!video.videoUrl) { res.status(400).json({ error: "This video has not been rendered yet" }); return; }

  const fullDuration = Math.max(1, video.duration ?? 15);
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0 || endSec <= startSec || endSec > fullDuration + 0.01) {
    res.status(400).json({ error: `Choose a valid time window within the ${fullDuration}s video` }); return;
  }
  const segDur = endSec - startSec;
  if (segDur > GROK_EDIT_MAX_SOURCE_SECONDS + 0.01) {
    res.status(400).json({ error: `A single refinement is limited to ${GROK_EDIT_MAX_SOURCE_SECONDS}s; choose a shorter window` }); return;
  }
  if (!instruction) { res.status(400).json({ error: "Describe what to change in the selected segment" }); return; }

  const { ready, missing } = checkGrokRenderRequirements();
  if (!ready) {
    logger.error({ missing }, "[refine] unavailable - missing configuration");
    res.status(503).json({ error: "Video refinement is temporarily unavailable" }); return;
  }

  const [user] = await db.select({ plan: usersTable.plan, isOwner: usersTable.isOwner }).from(usersTable).where(eq(usersTable.id, userId));
  if (user?.isOwner !== true) { res.status(403).json({ error: "Video refinement is temporarily unavailable for this account." }); return; }
  const plan = user?.plan ?? "trial";
  const requiredSeconds = grokBillableSeconds(undefined, segDur);

  const { allowed, balance, message } = await checkVideoSeconds(userId, plan, requiredSeconds);
  if (!allowed) {
    res.status(402).json({ error: "Insufficient video seconds", message: message ?? "Not enough video seconds to refine.", requiredSeconds, remainingSeconds: balance.totalRemaining });
    return;
  }

  // Atomic claim prevents a refine racing a render or another refine.
  const claimed = await db.update(videosTable).set({
    renderStatus: "queued", renderError: null, renderStartedAt: new Date(), renderCompletedAt: null,
  }).where(and(
    eq(videosTable.id, videoId),
    sql`${videosTable.renderStatus} NOT IN ('queued', 'processing')`,
  )).returning({ id: videosTable.id });
  if (claimed.length === 0) { res.status(409).json({ error: "A render or refinement is already in progress for this video" }); return; }

  const deducted = await deductRefineVideoSeconds(userId, requiredSeconds, videoId, projectId, `Refine ${segDur.toFixed(1)}s of "${video.title}"`);
  if (!deducted) {
    await db.update(videosTable).set({ renderStatus: "idle" }).where(and(eq(videosTable.id, videoId), eq(videosTable.renderStatus, "queued")));
    res.status(402).json({ error: "Insufficient video seconds", message: "Your available video seconds were used elsewhere. Refresh and try again." }); return;
  }

  startVideoRefine(videoId, startSec, endSec, instruction);
  res.status(202).json({ status: "queued", startSec, endSec });
});

export default router;
