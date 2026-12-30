import { Router } from "express";
import { eq, desc, asc } from "drizzle-orm";
import { db, calendarActivitiesTable } from "@workspace/db";
import { requireProjectOwnershipParam, requireActiveSubscription } from "../lib/authz.js";
import { generateJsonFast } from "../lib/aiJson.js";
import { sendCustomerFacingAiError } from "../lib/aiCustomerError.js";
import { meetsMinPlan } from "../lib/planLimits.js";
import { getGroundingContext, renderGroundingBlock } from "../lib/projectContext.js";

// Content Calendar planning workspace. Manual activities + AI-assisted
// weekly/monthly planning live in calendar_activities. Actual scheduled social
// posts and email campaigns remain the authoritative source in social_posts /
// email_campaigns; this module does not introduce a second scheduling engine.

const router = Router();

router.param("id", requireProjectOwnershipParam());

const STATUSES = new Set(["planned", "draft", "ready", "scheduled", "published", "failed"]);
const TYPES = new Set(["social", "email", "video", "image", "campaign", "other"]);

function serialize(a: typeof calendarActivitiesTable.$inferSelect) {
  return {
    ...a,
    scheduledAt: a.scheduledAt?.toISOString() ?? null,
    createdAt: a.createdAt.toISOString(),
    updatedAt: a.updatedAt.toISOString(),
  };
}

function cleanStatus(s: unknown): string | null {
  if (typeof s !== "string") return null;
  const v = s.toLowerCase();
  return STATUSES.has(v) ? v : null;
}

function cleanType(t: unknown): string {
  if (typeof t !== "string") return "other";
  const v = t.toLowerCase();
  return TYPES.has(v) ? v : "other";
}

async function loadOwnedActivity(projectId: number, activityId: number) {
  const [activity] = await db
    .select()
    .from(calendarActivitiesTable)
    .where(eq(calendarActivitiesTable.id, activityId));
  if (!activity || activity.projectId !== projectId) return null;
  return activity;
}

// ── List planned activities ──────────────────────────────────────────────────
router.get("/projects/:id/calendar/activities", async (req, res): Promise<void> => {
  const projectId = parseInt(req.params.id as string, 10);
  const activities = await db
    .select()
    .from(calendarActivitiesTable)
    .where(eq(calendarActivitiesTable.projectId, projectId))
    .orderBy(asc(calendarActivitiesTable.scheduledAt), desc(calendarActivitiesTable.createdAt));
  res.json(activities.map(serialize));
});

// ── Create manual activity ───────────────────────────────────────────────────
router.post("/projects/:id/calendar/activities", async (req, res): Promise<void> => {
  const projectId = parseInt(req.params.id as string, 10);
  const body = (req.body ?? {}) as Record<string, unknown>;

  const title = typeof body.title === "string" ? body.title.trim() : "";
  if (!title) {
    res.status(400).json({ error: "Title is required" });
    return;
  }

  let status = cleanStatus(body.status) ?? "planned";
  if (status === "published" && body.publishConfirmed !== true) {
    res.status(400).json({ error: "Marking an activity published requires an explicit publication action." });
    return;
  }

  const scheduledAt = body.scheduledAt ? new Date(String(body.scheduledAt)) : null;
  if (scheduledAt && Number.isNaN(scheduledAt.getTime())) {
    res.status(400).json({ error: "Invalid scheduledAt" });
    return;
  }

  const [inserted] = await db
    .insert(calendarActivitiesTable)
    .values({
      projectId,
      title,
      description: typeof body.description === "string" ? body.description : null,
      type: cleanType(body.type),
      status,
      scheduledAt,
      campaignId: typeof body.campaignId === "number" ? body.campaignId : null,
      assetId: typeof body.assetId === "number" ? body.assetId : null,
      sourceModule: typeof body.sourceModule === "string" ? body.sourceModule : null,
      sourceId: typeof body.sourceId === "number" ? body.sourceId : null,
    })
    .returning();

  res.status(201).json(serialize(inserted));
});

// ── Update / reschedule / change status ──────────────────────────────────────
router.patch("/projects/:id/calendar/activities/:activityId", async (req, res): Promise<void> => {
  const projectId = parseInt(req.params.id as string, 10);
  const activityId = parseInt(req.params.activityId as string, 10);
  if (Number.isNaN(activityId)) {
    res.status(400).json({ error: "Invalid activity id" });
    return;
  }

  const activity = await loadOwnedActivity(projectId, activityId);
  if (!activity) {
    res.status(404).json({ error: "Activity not found" });
    return;
  }

  const body = (req.body ?? {}) as Record<string, unknown>;
  const patch: Record<string, unknown> = { updatedAt: new Date() };

  if (typeof body.title === "string" && body.title.trim()) patch.title = body.title.trim();
  if (body.description !== undefined) patch.description = typeof body.description === "string" ? body.description : null;
  if (body.type !== undefined) patch.type = cleanType(body.type);

  if (body.status !== undefined) {
    const status = cleanStatus(body.status);
    if (!status) {
      res.status(400).json({ error: "Invalid status" });
      return;
    }
    if (status === "published" && body.publishConfirmed !== true) {
      res.status(400).json({ error: "Marking an activity published requires an explicit publication action." });
      return;
    }
    patch.status = status;
  }

  if (body.scheduledAt !== undefined) {
    const scheduledAt = body.scheduledAt ? new Date(String(body.scheduledAt)) : null;
    if (scheduledAt && Number.isNaN(scheduledAt.getTime())) {
      res.status(400).json({ error: "Invalid scheduledAt" });
      return;
    }
    patch.scheduledAt = scheduledAt;
  }

  if (body.campaignId !== undefined) patch.campaignId = typeof body.campaignId === "number" ? body.campaignId : null;
  if (body.assetId !== undefined) patch.assetId = typeof body.assetId === "number" ? body.assetId : null;
  if (body.sourceModule !== undefined) patch.sourceModule = typeof body.sourceModule === "string" ? body.sourceModule : null;
  if (body.sourceId !== undefined) patch.sourceId = typeof body.sourceId === "number" ? body.sourceId : null;

  const [updated] = await db
    .update(calendarActivitiesTable)
    .set(patch)
    .where(eq(calendarActivitiesTable.id, activityId))
    .returning();

  res.json(serialize(updated));
});

// ── Delete ───────────────────────────────────────────────────────────────────
router.delete("/projects/:id/calendar/activities/:activityId", async (req, res): Promise<void> => {
  const projectId = parseInt(req.params.id as string, 10);
  const activityId = parseInt(req.params.activityId as string, 10);
  if (Number.isNaN(activityId)) {
    res.status(400).json({ error: "Invalid activity id" });
    return;
  }
  const activity = await loadOwnedActivity(projectId, activityId);
  if (!activity) {
    res.status(404).json({ error: "Activity not found" });
    return;
  }
  await db.delete(calendarActivitiesTable).where(eq(calendarActivitiesTable.id, activityId));
  res.json({ ok: true });
});

// ── AI-assisted weekly/monthly planning ──────────────────────────────────────
router.post("/projects/:id/calendar/plan", requireActiveSubscription, async (req, res): Promise<void> => {
  // AI calendar generation is NOT included in the Trial Pack. Manual planning
  // (POST activities, drag/drop, edits) stays fully available on trial.
  if (!req.isPlatformOwner && !meetsMinPlan(req.project?.plan ?? "trial", "starter")) {
    res.status(403).json({ error: "AI calendar generation is available on paid plans. Manual content planning is available on your trial." });
    return;
  }

  const projectId = parseInt(req.params.id as string, 10);
  const body = (req.body ?? {}) as Record<string, unknown>;
  const horizon = body.horizon === "month" ? "month" : "week";
  const requested = typeof body.count === "number" ? body.count : horizon === "month" ? 12 : 6;
  const count = Math.min(Math.max(1, requested), 30);

  const ctx = await getGroundingContext(projectId);
  const contextBlock = ctx ? renderGroundingBlock(ctx) : "No business analysis has been run yet for this project.";

  let plan;
  try {
    plan = await generateJsonFast<{
      activities: Array<{ title: string; type: string; dayOffset: number; description?: string }>;
    }>({
      projectId,
      locale:
        typeof (req.body as { targetLocale?: unknown })?.targetLocale === "string"
          ? (req.body as { targetLocale: string }).targetLocale
          : undefined,
      label: "content-calendar",
      system:
        "You are a senior marketing planner inside GrowthForge. Produce a realistic, varied content plan " +
        "grounded in the business context. Return ONLY JSON.",
      prompt:
        `Business context:\n${contextBlock}\n\n` +
        `Build a ${horizon} marketing content plan with ${count} activities. Spread them across the ${horizon} ` +
        `(dayOffset 0 = today, up to ${horizon === "month" ? 30 : 6} days out). For each activity return:\n` +
        `{"title": string, "type": one of social|email|video|image|campaign, "dayOffset": number, "description": string}.\n` +
        `Return JSON: {"activities": [...]}`,
    });
  } catch (err) {
    req.log.error({ err }, "Calendar plan generation failed");
    if (sendCustomerFacingAiError(res, err)) return;
    res.status(502).json({ error: "Plan generation failed" });
    return;
  }

  const today = new Date();
  const rows = (plan.activities ?? [])
    .filter((a) => a && typeof a.title === "string" && a.title.trim())
    .slice(0, count)
    .map((a) => {
      const d = new Date(today);
      d.setDate(today.getDate() + Math.max(0, Math.min(Number(a.dayOffset) || 0, 90)));
      return {
        projectId,
        title: a.title.trim(),
        description: typeof a.description === "string" ? a.description : null,
        type: cleanType(a.type),
        status: "planned" as const,
        scheduledAt: d,
      };
    });

  const inserted = rows.length
    ? await db.insert(calendarActivitiesTable).values(rows).returning()
    : [];

  res.status(201).json({ activities: inserted.map(serialize) });
});

export default router;
