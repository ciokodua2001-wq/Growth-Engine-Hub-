import { Router, type IRouter } from "express";
import { ne, eq, desc, count, and, isNull, inArray } from "drizzle-orm";
import { db } from "@workspace/db";
import {
  usersTable,
  projectsTable,
  activityTable,
  businessAnalysisTable,
  videosTable,
  campaignsTable,
  competitorsTable,
  contentTable,
  socialPostsTable,
  emailCampaignsTable,
  adCreativesTable,
  marketingStrategyTable,
  teamMembersTable,
} from "@workspace/db";
import {
  CreateProjectBody,
  UpdateProjectBody,
  UpdateProjectParams,
  DeleteProjectParams,
  GetProjectParams,
  GetProjectDashboardParams,
} from "@workspace/api-zod";
import { requireUserId, requireProjectOwnershipParam } from "../lib/authz.js";
import { PLAN_PROJECT_LIMITS, overlayOwnerPlan, applyOwnerPlanToProjects, computeEffectivePlan, PLAN_INELIGIBLE } from "../lib/planLimits.js";

const router: IRouter = Router();

// Every route below has an `:id` segment except `GET/POST /projects`, which are handled
// explicitly. This verifies auth + ownership once per request and attaches `req.project`.
router.param("id", requireProjectOwnershipParam());

router.get("/projects", async (req, res): Promise<void> => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const owned = await db
    .select()
    .from(projectsTable)
    .where(and(eq(projectsTable.ownerId, userId), isNull(projectsTable.deletedAt)))
    .orderBy(desc(projectsTable.createdAt));

  // "Shared With Me": projects where the user is an active team member.
  const sharedRows = await db
    .select({ project: projectsTable })
    .from(teamMembersTable)
    .innerJoin(projectsTable, eq(teamMembersTable.projectId, projectsTable.id))
    .where(and(eq(teamMembersTable.userId, userId), eq(teamMembersTable.status, "active"), isNull(projectsTable.deletedAt)));
  const ownedIds = new Set(owned.map((p) => p.id));
  const shared = sharedRows
    .filter((r) => !ownedIds.has(r.project.id))
    .map((r) => ({ ...r.project, isOwner: false, isShared: true }));

  const [userRow] = await db
    .select({
      plan: usersTable.plan,
      subscriptionStatus: usersTable.subscriptionStatus,
      subscriptionPeriodEnd: usersTable.subscriptionPeriodEnd,
      cancelAtPeriodEnd: usersTable.cancelAtPeriodEnd,
      trialEndsAt: usersTable.trialEndsAt,
      subscriptionPastDueSince: usersTable.subscriptionPastDueSince,
      isOwner: usersTable.isOwner,
    })
    .from(usersTable)
    .where(eq(usersTable.id, userId));
  // Effective (status-aware) plan governs whether a paid plan is persisted to the
  // projects table. A cancelled/expired subscription must not self-heal projects
  // to a paid plan; the listing/overlay below reflects the effective plan.
  const effectivePlan = userRow?.plan ? computeEffectivePlan(userRow) : null;
  const isActivePaid = !!effectivePlan && effectivePlan !== PLAN_INELIGIBLE && effectivePlan !== "trial";

  if (isActivePaid && owned.some((p) => p.plan !== effectivePlan)) {
    try {
      await applyOwnerPlanToProjects(userId, effectivePlan!);
    } catch {
      // Overlay still unlocks the workspace even if the persist write fails.
    }
  }

  const extraOwnerIds = [
    ...new Set(shared.map((p) => p.ownerId).filter((id): id is string => Boolean(id) && id !== userId)),
  ];
  const extraPlans = new Map<string, string>();
  if (extraOwnerIds.length) {
    const extraRows = await db
      .select({
        id: usersTable.id,
        plan: usersTable.plan,
        subscriptionStatus: usersTable.subscriptionStatus,
        subscriptionPeriodEnd: usersTable.subscriptionPeriodEnd,
        cancelAtPeriodEnd: usersTable.cancelAtPeriodEnd,
        trialEndsAt: usersTable.trialEndsAt,
        subscriptionPastDueSince: usersTable.subscriptionPastDueSince,
        isOwner: usersTable.isOwner,
      })
      .from(usersTable)
      .where(inArray(usersTable.id, extraOwnerIds));
    // Shared-project access uses the OWNER's effective (status-aware) entitlement,
    // never a stale/raw paid plan.
    for (const row of extraRows) extraPlans.set(row.id, computeEffectivePlan(row));
  }

  res.json([
    // Listing reflects the authoritative effective entitlement (so cancelled /
    // expired / trial-expired accounts no longer see a paid plan).
    ...owned.map((p) => ({ ...overlayOwnerPlan(p, effectivePlan), isOwner: true, isShared: false })),
    ...shared.map((p) => {
      const plan = p.ownerId === userId ? effectivePlan : extraPlans.get(p.ownerId ?? "") ?? null;
      return { ...overlayOwnerPlan(p, plan), isOwner: false, isShared: true };
    }),
  ]);
});

// Plan tier ordering - higher index = higher tier
const PLAN_TIER_ORDER = ["trial", "starter", "get-going", "growth", "agency"];

router.post("/projects", async (req, res): Promise<void> => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const [userRow] = await db
    .select({
      plan: usersTable.plan,
      subscriptionStatus: usersTable.subscriptionStatus,
      subscriptionPeriodEnd: usersTable.subscriptionPeriodEnd,
      cancelAtPeriodEnd: usersTable.cancelAtPeriodEnd,
      trialEndsAt: usersTable.trialEndsAt,
      subscriptionPastDueSince: usersTable.subscriptionPastDueSince,
      isOwner: usersTable.isOwner,
    })
    .from(usersTable)
    .where(eq(usersTable.id, userId));

  const parsed = CreateProjectBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  // Determine the user's effective plan: the highest tier across all their
  // non-deleted projects. This is a best-effort heuristic until Stripe is
  // integrated and plan lives on the user record instead of per-project.
  const existing = await db
    .select({ plan: projectsTable.plan })
    .from(projectsTable)
    .where(and(eq(projectsTable.ownerId, userId), isNull(projectsTable.deletedAt)));

  const bestPlan = existing.reduce<string>((best, p) => {
    const bestIdx = PLAN_TIER_ORDER.indexOf(best);
    const thisIdx = PLAN_TIER_ORDER.indexOf(p.plan);
    return thisIdx > bestIdx ? p.plan : best;
  }, "trial");

  // The user's EFFECTIVE (status-aware) entitlement is authoritative; fall back
  // to the best-plan heuristic only for legacy accounts without a plan on record.
  const effectivePlan = userRow?.plan ? computeEffectivePlan(userRow) : bestPlan;

  const projectLimit = PLAN_PROJECT_LIMITS[effectivePlan] ?? 1;
  if (existing.length >= projectLimit) {
    const planLabel =
      effectivePlan === PLAN_INELIGIBLE
        ? "current"
        : effectivePlan.charAt(0).toUpperCase() + effectivePlan.slice(1);
    res.status(403).json({
      error: "project_limit_reached",
      message: `Your ${planLabel} plan allows up to ${projectLimit} project${projectLimit === 1 ? "" : "s"}. Upgrade your plan to create more.`,
    });
    return;
  }

  // Inherit the creating user's plan so upgraded accounts keep their tier on
  // new projects (never taken from the client).
  const [project] = await db
    .insert(projectsTable)
    .values({ ...parsed.data, ownerId: userId, plan: effectivePlan })
    .returning();
  res.status(201).json(project);
});

router.get("/projects/:id", async (req, res): Promise<void> => {
  const params = GetProjectParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  res.json(req.project);
});

router.patch("/projects/:id", async (req, res): Promise<void> => {
  const params = UpdateProjectParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const parsed = UpdateProjectBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const [project] = await db
    .update(projectsTable)
    .set(parsed.data)
    .where(and(eq(projectsTable.id, params.data.id), eq(projectsTable.ownerId, req.project!.ownerId!)))
    .returning();
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }
  res.json(project);
});

/** Persist the project-wide output language (validated; "" or "en" resets to the English default). */
router.patch("/projects/:id/output-language", async (req, res): Promise<void> => {
  const projectId = parseInt(req.params.id as string, 10);
  if (Number.isNaN(projectId)) { res.status(400).json({ error: "Invalid project id" }); return; }
  const { normalizeOutputLanguage } = await import("../lib/outputLanguage.js");
  const raw = (req.body as { outputLanguage?: unknown })?.outputLanguage;
  if (typeof raw !== "string") { res.status(400).json({ error: "outputLanguage must be a string" }); return; }
  const normalized = normalizeOutputLanguage(raw);
  if (normalized === undefined) {
    res.status(400).json({ error: "Unsupported output language", supported: ["", "en", "es-MX", "de-DE", "fr-FR", "pt-BR"] });
    return;
  }
  const [project] = await db
    .update(projectsTable)
    .set({ outputLanguage: normalized === "en" ? null : normalized })
    .where(and(eq(projectsTable.id, projectId), eq(projectsTable.ownerId, req.project!.ownerId!)))
    .returning();
  if (!project) { res.status(404).json({ error: "Project not found" }); return; }
  res.json({ projectId, outputLanguage: normalized });
});

router.delete("/projects/:id", async (req, res): Promise<void> => {
  const params = DeleteProjectParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const [project] = await db
    .update(projectsTable)
    .set({ deletedAt: new Date() })
    .where(and(eq(projectsTable.id, params.data.id), eq(projectsTable.ownerId, req.project!.ownerId!), isNull(projectsTable.deletedAt)))
    .returning();
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }
  res.sendStatus(204);
});

router.get("/projects/:id/dashboard", async (req, res): Promise<void> => {
  const params = GetProjectDashboardParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const projectId = params.data.id;

  const [contentCountResult] = await db.select({ count: count() }).from(contentTable).where(eq(contentTable.projectId, projectId));
  const [videosCountResult] = await db.select({ count: count() }).from(videosTable).where(eq(videosTable.projectId, projectId));
  const [campaignsCountResult] = await db.select({ count: count() }).from(campaignsTable).where(eq(campaignsTable.projectId, projectId));
  const [competitorsCountResult] = await db.select({ count: count() }).from(competitorsTable).where(eq(competitorsTable.projectId, projectId));
  const [adsCountResult] = await db.select({ count: count() }).from(adCreativesTable).where(and(eq(adCreativesTable.projectId, projectId), ne(adCreativesTable.status, "quarantined_placeholder")));
  const [emailsCountResult] = await db.select({ count: count() }).from(emailCampaignsTable).where(eq(emailCampaignsTable.projectId, projectId));
  const [socialCountResult] = await db.select({ count: count() }).from(socialPostsTable).where(eq(socialPostsTable.projectId, projectId));

  const [analysis] = await db.select({ status: businessAnalysisTable.status }).from(businessAnalysisTable).where(eq(businessAnalysisTable.projectId, projectId)).orderBy(desc(businessAnalysisTable.createdAt));
  const [strategy] = await db.select({ id: marketingStrategyTable.id }).from(marketingStrategyTable).where(eq(marketingStrategyTable.projectId, projectId));

  const recentActivity = await db.select().from(activityTable).where(eq(activityTable.projectId, projectId)).orderBy(desc(activityTable.createdAt)).limit(10);

  res.json({
    projectId,
    totalContent: Number(contentCountResult?.count ?? 0),
    totalVideos: Number(videosCountResult?.count ?? 0),
    totalCampaigns: Number(campaignsCountResult?.count ?? 0),
    totalCompetitors: Number(competitorsCountResult?.count ?? 0),
    totalAds: Number(adsCountResult?.count ?? 0),
    totalEmails: Number(emailsCountResult?.count ?? 0),
    totalSocialPosts: Number(socialCountResult?.count ?? 0),
    analysisStatus: analysis?.status ?? null,
    hasStrategy: !!strategy,
    recentActivity: recentActivity.map(a => ({
      id: a.id,
      type: a.type,
      description: a.description,
      createdAt: a.createdAt.toISOString(),
    })),
    topMetrics: [
      { label: "Content Generated", value: String(Number(contentCountResult?.count ?? 0)), change: 12, trend: "up" },
      { label: "Videos Created", value: String(Number(videosCountResult?.count ?? 0)), change: 8, trend: "up" },
      { label: "Active Campaigns", value: String(Number(campaignsCountResult?.count ?? 0)), change: 5, trend: "up" },
      { label: "Competitors Tracked", value: String(Number(competitorsCountResult?.count ?? 0)), change: 2, trend: "up" },
    ],
  });
});

export default router;
