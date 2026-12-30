import { Router, type IRouter } from "express";
import { eq, desc, and } from "drizzle-orm";
import { db } from "@workspace/db";
import { videosTable, activityTable } from "@workspace/db";
import { consumeQuota, getQuotaRemaining, releaseQuota } from "../lib/planLimits.js";
import { deductPurchasedBlueprints, refundPurchasedBlueprints } from "../lib/videoWallet.js";
import { randomUUID } from "node:crypto";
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
import { resolveEffectiveOutputLanguage } from "../lib/outputLanguage.js";
import { sendCustomerFacingAiError } from "../lib/aiCustomerError.js";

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

  // Validate/resolve the requested language before consuming any allowance.
  let requestLanguage: Awaited<ReturnType<typeof resolveEffectiveOutputLanguage>>;
  try {
    requestLanguage = await resolveEffectiveOutputLanguage(parsed.data.targetLocale ?? undefined, projectId);
  } catch (err) {
    if (sendCustomerFacingAiError(res, err)) return;
    throw err;
  }

  // ── My Script mode: the customer supplies exact dialogue. Do NOT run it
  // through AI blueprint generation (which would rewrite the words). Store the
  // verbatim script and let scene decomposition add cinematic direction around
  // those exact words. Approval still gates paid generation.
  if (mode === "my_script") {
    const script = (parsed.data.prompt ?? "").trim();
    if (!script) { res.status(422).json({ error: "My Script requires the exact dialogue" }); return; }
    const inserted = await db.insert(videosTable).values([{
      projectId,
      outputLanguage: requestLanguage,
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

  // Commercial consumption rule (approved): a new blueprint consumes the
  // included monthly `video_blueprints` allowance FIRST, then purchased
  // blueprint capacity. A batch may span both pools. Rendering seconds are
  // never consumed here - only at render time, independently of duration.
  const userId = req.project!.ownerId!;
  const remaining = await getQuotaRemaining(projectId, "video_blueprints");
  const monthlyAvailable = Math.max(0, Math.floor(isFinite(remaining) ? remaining : 0));
  const monthlyTake = Math.min(count, monthlyAvailable);
  let monthlyConsumed = 0;
  let purchasedConsumed = 0;

  if (monthlyTake > 0) {
    const quota = await consumeQuota(projectId, "video_blueprints", monthlyTake);
    if (!quota.allowed) {
      res.status(403).json({ error: quota.message });
      return;
    }
    monthlyConsumed = monthlyTake;
  }

  const needPurchased = count - monthlyConsumed;
  // Stable operation identifier: client-supplied key scoped to the owner so a
  // retry of the same logical generation is idempotent for reserve/refund.
  const blueprintOpKey =
    parsed.data.operationKey
      ? `${userId}:${parsed.data.operationKey}`
      : randomUUID();
  if (needPurchased > 0) {
    const r = await deductPurchasedBlueprints(userId, needPurchased, projectId, `Blueprint generation (${req.project!.name ?? ""})`, blueprintOpKey);
    if (!r.ok) {
      if (monthlyConsumed > 0) {
        await releaseQuota(projectId, "video_blueprints", monthlyConsumed).catch((relErr) => req.log.error({ err: relErr }, "Failed to release monthly blueprint quota"));
      }
      res.status(403).json({
        error: "Not enough blueprint capacity.",
        message: "Add video time to get more AI blueprints and rendering seconds.",
        canPurchase: true,
      });
      return;
    }
    purchasedConsumed = needPurchased;
  }

  count = monthlyConsumed + purchasedConsumed;
  if (count <= 0) {
    res.status(403).json({ error: "No blueprint capacity available.", canPurchase: true });
    return;
  }

  // Effective language: explicit per-request targetLocale wins, otherwise the
  // project's persistent output language. Snapshotted onto each video row so
  // async renders keep it regardless of later preference changes/restarts.
  let videoResults: VideoBlueprintResult[];
  try {
    videoResults = await generateVideoBlueprints(ctx, { count, type: parsed.data.type, prompt: parsed.data.prompt, sampleScript: parsed.data.sampleScript, targetDuration: parsed.data.targetDuration, locale: parsed.data.targetLocale ?? undefined });
  } catch (err) {
    // Restore both pools exactly once on failure (idempotent: both floor at 0).
    if (monthlyConsumed > 0) {
      await releaseQuota(projectId, "video_blueprints", monthlyConsumed).catch((relErr) => req.log.error({ err: relErr }, "Failed to release monthly blueprint quota"));
    }
    if (purchasedConsumed > 0) {
      await refundPurchasedBlueprints(userId, purchasedConsumed, projectId, "Refund failed blueprint generation", blueprintOpKey + ":refund").catch((relErr) => req.log.error({ err: relErr }, "Failed to refund purchased blueprints"));
    }
    req.log.error({ err }, "Video blueprint generation failed");
    if (sendCustomerFacingAiError(res, err)) return;
    res.status(502).json({ error: "Failed to generate video blueprints" });
    return;
  }

  const inserted = await db.insert(videosTable).values(
    videoResults.map(t => ({ ...t, projectId, outputLanguage: requestLanguage, status: "complete" as const, cinematicPlan: attachLogoToCinematicPlan(t.cinematicPlan, parsed.data.logoAssetId ?? null) }))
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
