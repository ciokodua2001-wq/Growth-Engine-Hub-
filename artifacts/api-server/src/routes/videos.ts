import { Router, type IRouter } from "express";
import { eq, desc, and } from "drizzle-orm";
import { db } from "@workspace/db";
import { videosTable, activityTable } from "@workspace/db";
import { consumeQuota, getQuotaRemaining, releaseQuota } from "../lib/planLimits.js";
import { checkVideoSeconds } from "../lib/videoWallet.js";
import { TRIAL_MAX_VIDEO_BATCH } from "../lib/trialLimits.js";
import { getGroundingContext } from "../lib/projectContext.js";
import { generateVideoBlueprints, type VideoBlueprintResult } from "../lib/contentGenerators.js";
import {
  ListVideosParams,
  GenerateVideosParams,
  GenerateVideosBody,
  GetVideoParams,
  UpdateVideoParams,
  UpdateVideoBody,
  DeleteVideoParams,
} from "@workspace/api-zod";
import { requireProjectOwnershipParam, requireActiveSubscription } from "../lib/authz.js";
import { recordGeneratedBatch } from "../lib/contentIntegrity.js";
import { GROK_STORAGE_REFERENCE_PREFIX } from "../lib/grokRenderer.js";

const router: IRouter = Router();

router.param("id", requireProjectOwnershipParam());

router.get("/projects/:id/videos", async (req, res): Promise<void> => {
  const params = ListVideosParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  const videos = await db.select().from(videosTable).where(eq(videosTable.projectId, params.data.id)).orderBy(desc(videosTable.createdAt));
  res.json(videos.map(v => ({ ...v, videoUrl: v.videoUrl?.startsWith(GROK_STORAGE_REFERENCE_PREFIX) ? `/api/projects/${v.projectId}/videos/${v.id}/media` : v.videoUrl, createdAt: v.createdAt.toISOString() })));
});

function attachLogoToCinematicPlan(cinematicPlan: string | null | undefined, logoAssetId: number | null | undefined): string | null | undefined {
  if (!logoAssetId) return cinematicPlan;
  try {
    const plan = cinematicPlan ? (JSON.parse(cinematicPlan) as Record<string, unknown>) : {};
    plan.branding = { logoAssetId };
    return JSON.stringify(plan);
  } catch {
    return cinematicPlan ?? JSON.stringify({ branding: { logoAssetId } });
  }
}

router.post("/projects/:id/videos", requireActiveSubscription, async (req, res): Promise<void> => {
  const params = GenerateVideosParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  const parsed = GenerateVideosBody.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; }

  const projectId = params.data.id;
  const mode = parsed.data.mode;
  let count = parsed.data.count ?? (mode === "auto" ? 9 : 3);

  // ── My Script mode: the customer supplies exact dialogue. Do NOT run it
  // through AI blueprint generation (which would rewrite the words). Store the
  // verbatim script and let scene decomposition add cinematic direction around
  // those exact words. Approval still gates paid generation.
  if (mode === "my_script") {
    const script = (parsed.data.prompt ?? "").trim();
    if (!script) { res.status(422).json({ error: "My Script requires the exact dialogue" }); return; }
    const inserted = await db.insert(videosTable).values([{
      projectId,
      title: parsed.data.type ?? "My Script",
      type: "my_script",
      status: "complete" as const,
      script,
      creativeMode: "my_script" as const,
      scriptStatus: "proposed" as const,
      duration: parsed.data.targetDuration ?? 30,
      cinematicPlan: parsed.data.logoAssetId ? JSON.stringify({ branding: { logoAssetId: parsed.data.logoAssetId } }) : null,
    }]).returning();
    res.json(inserted.map(v => ({ ...v, createdAt: v.createdAt.toISOString() })));
    return;
  }

  const ctx = await getGroundingContext(projectId);
  if (!ctx) {
    res.status(409).json({ error: "Run business analysis before generating video blueprints" });
    return;
  }

  // Trial-plan batches are capped smaller than the platform's normal batch size to
  // keep a single generation event's AI cost bounded (part of the overall trial spend cap).
  if (req.project!.plan === "trial") {
    count = Math.min(count, TRIAL_MAX_VIDEO_BATCH);
  }

  // Commercial consumption rule: a video blueprint is billable against the
  // included monthly `video_blueprints` allowance FIRST. When that monthly
  // count is exhausted, the customer may still create blueprints against their
  // video-seconds wallet (monthly remainder, then purchased balance) which is
  // deducted at render time — without forcing a subscription upgrade.
  const remaining = await getQuotaRemaining(projectId, "video_blueprints");
  let usingPurchasedCapacity = false;
  if (remaining <= 0) {
    const userId = req.project!.ownerId!;
    const check = await checkVideoSeconds(userId, req.project!.plan, count * 15);
    if (!check.allowed) {
      res.status(403).json({
        error: "Monthly promotional video limit reached.",
        message: check.message ?? "Add video time to continue creating videos.",
        canPurchase: true,
      });
      return;
    }
    // Cap the batch to the seconds capacity actually available (15s per video).
    count = Math.min(count, Math.max(1, Math.floor(check.balance.totalRemaining / 15)));
    usingPurchasedCapacity = true;
  } else {
    count = Math.min(count, isFinite(remaining) ? remaining : count);
    const quota = await consumeQuota(projectId, "video_blueprints", count);
    if (!quota.allowed) {
      res.status(403).json({ error: quota.message });
      return;
    }
  }

  let videoResults: VideoBlueprintResult[];
  try {
    videoResults = await generateVideoBlueprints(ctx, { count, type: parsed.data.type, prompt: parsed.data.prompt, sampleScript: parsed.data.sampleScript, targetDuration: parsed.data.targetDuration, locale: parsed.data.targetLocale ?? undefined });
  } catch (err) {
    // Restore the reserved quota so a failed generation never permanently
    // consumes blueprint allowance (idempotent: releaseQuota floors at 0).
    // Purchased-capacity runs did not consume blueprint quota, so skip release.
    if (!usingPurchasedCapacity) {
      await releaseQuota(projectId, "video_blueprints", count).catch((relErr) => req.log.error({ err: relErr }, "Failed to release video blueprint quota"));
    }
    req.log.error({ err }, "Video blueprint generation failed");
    res.status(502).json({ error: "Failed to generate video blueprints" });
    return;
  }

  const inserted = await db.insert(videosTable).values(
    videoResults.map(t => ({ ...t, projectId, status: "complete" as const, cinematicPlan: attachLogoToCinematicPlan(t.cinematicPlan, parsed.data.logoAssetId ?? null) }))
  ).returning();

  await recordGeneratedBatch({
    userId: req.project!.ownerId!,
    projectId,
    contentType: "video_blueprints",
    items: inserted.map((v) => ({
      id: v.id,
      data: { title: v.title, type: v.type, script: v.script, storyboard: v.storyboard, voiceover: v.voiceover },
      summary: v.title,
    })),
  });

  await db.insert(activityTable).values({
    projectId,
    type: "videos",
    description: `Generated ${inserted.length} marketing videos`,
  });

  res.json(inserted.map(v => ({ ...v, createdAt: v.createdAt.toISOString() })));
});

router.get("/projects/:id/videos/:videoId", async (req, res): Promise<void> => {
  const params = GetVideoParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  const [video] = await db.select().from(videosTable).where(and(eq(videosTable.id, params.data.videoId), eq(videosTable.projectId, params.data.id)));
  if (!video) { res.status(404).json({ error: "Video not found" }); return; }
  res.json({ ...video, videoUrl: video.videoUrl?.startsWith(GROK_STORAGE_REFERENCE_PREFIX) ? `/api/projects/${video.projectId}/videos/${video.id}/media` : video.videoUrl, createdAt: video.createdAt.toISOString() });
});

router.patch("/projects/:id/videos/:videoId", async (req, res): Promise<void> => {
  const params = UpdateVideoParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  const parsed = UpdateVideoBody.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; }
  const updateData: Record<string, unknown> = { ...parsed.data };
  // Any changed script invalidates its approval and audio review. Otherwise an
  // old approvedScript or transcript can silently override the customer's edit.
  if (typeof parsed.data.script === "string") {
    const [current] = await db
      .select({ script: videosTable.script, approvedScript: videosTable.approvedScript })
      .from(videosTable)
      .where(and(eq(videosTable.id, params.data.videoId), eq(videosTable.projectId, params.data.id)));
    if (current && current.script !== parsed.data.script) {
      updateData.scriptStatus = "proposed";
      updateData.approvedScript = null;
      updateData.approvedAt = null;
      updateData.fidelityStatus = "unverified";
      updateData.fidelityReport = null;
      updateData.dialogueTranscript = null;
      updateData.transcriptStatus = "pending";
    }
  }
  const [video] = await db.update(videosTable).set(updateData).where(and(eq(videosTable.id, params.data.videoId), eq(videosTable.projectId, params.data.id))).returning();
  if (!video) { res.status(404).json({ error: "Video not found" }); return; }
  res.json({ ...video, videoUrl: video.videoUrl?.startsWith(GROK_STORAGE_REFERENCE_PREFIX) ? `/api/projects/${video.projectId}/videos/${video.id}/media` : video.videoUrl, createdAt: video.createdAt.toISOString() });
});

router.delete("/projects/:id/videos/:videoId", async (req, res): Promise<void> => {
  const params = DeleteVideoParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  const [video] = await db.delete(videosTable).where(and(eq(videosTable.id, params.data.videoId), eq(videosTable.projectId, params.data.id))).returning();
  if (!video) { res.status(404).json({ error: "Video not found" }); return; }
  res.sendStatus(204);
});

export default router;
