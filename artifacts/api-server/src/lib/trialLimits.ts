import { eq, and, sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { projectsTable, trialUsageTable, personasTable, assetsTable } from "@workspace/db";

// Owner-finalized Trial Pack (7 days, $0, no credit card). Every allowance is
// cumulative across the trial - never daily reset, login reset, or restored by
// regeneration/deletion. Keep frontend copy (plans.tsx / landing FAQ /
// images.tsx / use-trial-usage.ts) in lockstep with these numbers:
//
//   Projects 1 · Business Analysis 1 · Competitor discovery 1 (up to 5
//   competitors) · Competitor report 1 · Customer personas 2 individuals ·
//   Marketing strategy 1 · Creative Image Studio 2 images · Commercial Video
//   Studio preview only (0 blueprints, 0 render seconds) · Forge AI 10
//   messages · Manual content calendar only.
//   NOT included: SEO Strategy, SEO Coach, Content Engine, Social Media
//   generation, Email Marketing, Ad Creatives, AI calendar generation,
//   Campaign Management, Team, White-label, custom uploads.
//
// Financial safeguards (target $0.09 / soft $0.11 / ceiling $0.14) live in
// trialBudget.ts + textProviderConfig.ts and MUST NOT be raised here.
export const TRIAL_LIMITS = {
  analysis: 1,
  competitors: 1,
  // Individual personas (not batches): a generation is clamped to remaining.
  personas: 2,
  strategy: 1,
  competitor_report: 1,
  // Social / email / ads are NOT part of the Trial Pack.
  social_posts: 0,
  email_campaigns: 0,
  video_blueprints: 0,
  ads: 0,
  // Creative Image Studio: 2 images total (individual images, incl. batches).
  image_generation: 2,
  agent_messages: 10,
  // Paid-only features: quota 0 blocks trial entirely.
  seo_strategy: 0,
  campaign_reports: 0,
  long_form_content: 0,
  seo_blog_posts: 0,
  seo_watchdog: 0,
} as const;

export type TrialFeature = keyof typeof TRIAL_LIMITS;

const FEATURE_LABELS: Record<TrialFeature, string> = {
  analysis: "website analysis",
  competitors: "competitor discovery",
  personas: "customer persona generation",
  strategy: "marketing strategy generation",
  competitor_report: "competitor report generation",
  social_posts: "social post generation",
  email_campaigns: "email campaign generation",
  video_blueprints: "video blueprint generation",
  ads: "ad creative generation",
  agent_messages: "Forge AI messages",
  image_generation: "AI image generation",
  seo_strategy: "AI SEO Strategy Builder",
  campaign_reports: "AI campaign report",
  long_form_content: "long-form AI content",
  seo_blog_posts: "SEO blog post generation",
  seo_watchdog: "SEO Coach check-in",
};

const FEATURE_UNITS: Record<TrialFeature, string> = {
  analysis: "time",
  competitors: "time",
  personas: "persona",
  strategy: "time",
  competitor_report: "time",
  social_posts: "post",
  email_campaigns: "time",
  video_blueprints: "time",
  ads: "ad",
  agent_messages: "message",
  image_generation: "image",
  seo_strategy: "strategy",
  campaign_reports: "report",
  long_form_content: "document",
  seo_blog_posts: "post",
  seo_watchdog: "check-in",
};

/** Trial-plan video blueprint batches are capped smaller than the platform's normal
 * "auto" batch size (9) to keep a single generation event's cost bounded. */
export const TRIAL_MAX_VIDEO_BATCH = 3;

/** Returns the project's plan, or null if the project doesn't exist. */
export async function getProjectPlan(projectId: number): Promise<string | null> {
  const [project] = await db.select().from(projectsTable).where(eq(projectsTable.id, projectId));
  return project?.plan ?? null;
}

export type TrialQuotaResult =
  | { allowed: true }
  | { allowed: false; message: string };

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Actual consumption evidence that predates or bypassed the counter. Counting the
 * real generated rows means users who already consumed the allowance (e.g. under
 * the former "5 images" / batch-persona rules) can never regain capacity, and
 * deleting/superseding rows cannot restore consumed quota once persisted.
 */
async function legacyConsumed(tx: Tx, projectId: number, feature: TrialFeature): Promise<number> {
  if (feature === "personas") {
    const [row] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(personasTable)
      .where(eq(personasTable.projectId, projectId));
    return row?.n ?? 0;
  }
  if (feature === "image_generation") {
    const [row] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(assetsTable)
      .where(and(eq(assetsTable.projectId, projectId), eq(assetsTable.type, "image")));
    return row?.n ?? 0;
  }
  return 0;
}

/** Remaining trial allowance for a feature (never negative). */
export async function getTrialRemaining(projectId: number, feature: TrialFeature): Promise<number> {
  const limit = TRIAL_LIMITS[feature];
  const [row] = await db
    .select({ count: trialUsageTable.count })
    .from(trialUsageTable)
    .where(and(eq(trialUsageTable.projectId, projectId), eq(trialUsageTable.feature, feature)));
  const legacy = await db.transaction((tx) => legacyConsumed(tx, projectId, feature));
  const consumed = Math.max(row?.count ?? 0, legacy);
  return Math.max(0, limit - consumed);
}

/** Baseline-aware usage snapshot for the trial usage API. */
export async function getTrialUsage(projectId: number): Promise<Map<string, number>> {
  const rows = await db.select().from(trialUsageTable).where(eq(trialUsageTable.projectId, projectId));
  const map = new Map(rows.map((r) => [r.feature, r.count] as const));
  for (const feature of ["personas", "image_generation"] as const) {
    const legacy = await db.transaction((tx) => legacyConsumed(tx, projectId, feature));
    const current = map.get(feature) ?? 0;
    if (legacy > current) map.set(feature, legacy);
  }
  return map;
}

/**
 * Atomically checks and consumes `amount` trial units. The row is created with
 * ON CONFLICT DO NOTHING and then locked FOR UPDATE, so concurrent requests
 * serialize on the same row and can never exceed the cumulative limit.
 */
export async function consumeTrialQuota(
  projectId: number,
  feature: TrialFeature,
  amount = 1,
): Promise<TrialQuotaResult> {
  const [project] = await db.select().from(projectsTable).where(eq(projectsTable.id, projectId));
  if (!project) {
    return { allowed: false, message: "Project not found" };
  }
  if (project.plan !== "trial") {
    return { allowed: true };
  }

  const limit = TRIAL_LIMITS[feature];
  const unit = FEATURE_UNITS[feature];
  const req = Math.max(1, Math.floor(amount));
  const plural = (n: number) => `${n} ${unit}${n === 1 ? "" : "s"}`;
  const limitMessage = (n: number) =>
    n === 0
      ? `${FEATURE_LABELS[feature][0].toUpperCase()}${FEATURE_LABELS[feature].slice(1)} isn't included in your free trial. Upgrade your plan to continue.`
      : `Trial limit reached: ${FEATURE_LABELS[feature]} is limited to ${plural(n)} during your trial. Upgrade your plan to continue.`;

  return db.transaction(async (tx) => {
    await tx
      .insert(trialUsageTable)
      .values({ projectId, feature, count: 0 })
      .onConflictDoNothing();
    const [existing] = await tx
      .select()
      .from(trialUsageTable)
      .where(and(eq(trialUsageTable.projectId, projectId), eq(trialUsageTable.feature, feature)))
      .for("update");

    const legacy = await legacyConsumed(tx, projectId, feature);
    const current = Math.max(existing?.count ?? 0, legacy);
    if (current + req > limit) {
      // Persist the baseline so later deletions of legacy rows cannot restore quota.
      if (existing && current !== existing.count) {
        await tx.update(trialUsageTable).set({ count: current }).where(eq(trialUsageTable.id, existing.id));
      }
      return { allowed: false, message: limitMessage(limit) } satisfies TrialQuotaResult;
    }

    const next = current + req;
    if (existing) {
      await tx.update(trialUsageTable).set({ count: next }).where(eq(trialUsageTable.id, existing.id));
    } else {
      await tx.insert(trialUsageTable).values({ projectId, feature, count: next });
    }
    return { allowed: true } satisfies TrialQuotaResult;
  });
}
