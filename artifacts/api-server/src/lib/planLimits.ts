import { eq, and, sum, inArray, isNull, sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { projectsTable, planUsageTable, trialUsageTable, videosTable, usersTable } from "@workspace/db";
import { consumeTrialQuota, getTrialRemaining, TRIAL_LIMITS, type TrialFeature } from "./trialLimits.js";
import { getPeriodEntitlement, resolveEffectiveLimit } from "./periodEntitlements.js";

export type PlanFeature = TrialFeature;
export type PaidPlan = "starter" | "get-going" | "growth" | "agency";

/**
 * Monthly per-feature limits for each paid plan.
 * Derived from the pricing cards in plans.tsx.
 * null = unlimited for that feature on that plan.
 */
export const PLAN_LIMITS: Record<PaidPlan, Record<PlanFeature, number | null>> = {
  starter: {
    analysis: 3,
    competitors: 2,
    competitor_report: 2,
    personas: 3,
    strategy: 1,
    social_posts: 50,
    email_campaigns: 10,
    ads: 10,
    video_blueprints: 8,
    agent_messages: 200,
    image_generation: 15,
    seo_strategy: 1,
    campaign_reports: 1,
    long_form_content: 0,
    seo_blog_posts: 5,
    seo_watchdog: 4,
  },
  "get-going": {
    analysis: 8,
    competitors: 6,
    competitor_report: 6,
    personas: 10,
    strategy: 3,
    social_posts: 100,
    email_campaigns: 30,
    ads: 30,
    video_blueprints: 20,
    agent_messages: 600,
    image_generation: 30,
    seo_strategy: 3,
    campaign_reports: 2,
    long_form_content: 30,
    seo_blog_posts: 15,
    seo_watchdog: 4,
  },
  growth: {
    analysis: 15,
    competitors: 12,
    competitor_report: 12,
    personas: 20,
    strategy: 6,
    social_posts: 200,
    email_campaigns: 60,
    ads: 60,
    video_blueprints: 50,
    agent_messages: 1000,
    image_generation: 60,
    seo_strategy: 6,
    campaign_reports: 5,
    long_form_content: 75,
    seo_blog_posts: 30,
    seo_watchdog: 12,
  },
  agency: {
    analysis: 30,
    competitors: 25,
    competitor_report: 25,
    personas: 50,
    strategy: 15,
    social_posts: 400,
    email_campaigns: 120,
    ads: 120,
    video_blueprints: 120,
    agent_messages: 4000,
    image_generation: 120,
    seo_strategy: 20,
    campaign_reports: 10,
    long_form_content: 200,
    seo_blog_posts: 100,
    seo_watchdog: 40,
  },
};

/** Maximum number of projects allowed per plan tier (enforced at project creation). */
export const PLAN_PROJECT_LIMITS: Record<string, number> = {
  trial: 1,
  starter: 1,
  "get-going": 3,
  growth: 6,
  agency: 20,
};

/**
 * Overlay the subscription holder's plan onto a project row.
 * `users.plan` is the source of truth; `projects.plan` can lag a checkout
 * until the cascade write lands. Does not mutate the original row.
 */
export function overlayOwnerPlan<T extends { plan: string }>(
  project: T,
  ownerPlan: string | null | undefined,
): T {
  if (!ownerPlan || ownerPlan === project.plan) return project;
  return { ...project, plan: ownerPlan };
}

/** Persist the owner's plan onto every non-deleted project they own. */
export async function applyOwnerPlanToProjects(ownerId: string, plan: string): Promise<number> {
  const rows = await db
    .update(projectsTable)
    .set({ plan })
    .where(and(eq(projectsTable.ownerId, ownerId), isNull(projectsTable.deletedAt)))
    .returning({ id: projectsTable.id });
  return rows.length;
}

export const FEATURE_LABELS: Record<PlanFeature, string> = {
  analysis: "website analysis",
  competitors: "competitor discovery",
  personas: "persona generation",
  strategy: "marketing strategy generation",
  competitor_report: "competitor report generation",
  social_posts: "social post generation",
  email_campaigns: "email campaign generation",
  video_blueprints: "promotional video production",
  ads: "ad creative generation",
  agent_messages: "Forge AI messages",
  image_generation: "AI image generation",
  seo_strategy: "AI SEO Strategy generation",
  campaign_reports: "AI campaign report",
  long_form_content: "long-form AI content",
  seo_blog_posts: "SEO blog post generation",
  seo_watchdog: "SEO Coach weekly check-in",
};

const PLAN_TIER_ORDER = ["trial", "starter", "get-going", "growth", "agency"] as const;

/**
 * Returns true if `projectPlan` is at or above `minPlan` in the tier hierarchy.
 * Unknown/custom plans fail-open (return true) so admin-set plans aren't blocked.
 */
export function meetsMinPlan(projectPlan: string, minPlan: string): boolean {
  const tiers = PLAN_TIER_ORDER as readonly string[];
  const projectIdx = tiers.indexOf(projectPlan);
  const minIdx = tiers.indexOf(minPlan);
  if (minIdx === -1) return false;   // unknown minPlan is a coding error - deny
  if (projectIdx === -1) return false; // unknown plan receives no paid access
  return projectIdx >= minIdx;
}

/** Returns the first instant of the current UTC calendar month (legacy/trial fallback). */
export function currentPeriodStart(): Date {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

/** Authoritative billing period for a paid subscription holder, falling back to
 *  calendar month only when no Stripe period has been recorded yet (trial/legacy). */
/** Authoritative billing period start for a subscription holder. Exported for
 *  the transactional reservation service to reuse the same period boundary. */
export async function resolvePeriodStart(userId: string | null): Promise<Date> {
  if (userId) {
    // Financially FULFILLED period first: Stripe's reported subscription period
    // is only a fallback, because customer.subscription.updated can advance it
    // before the renewal invoice is actually paid.
    const { resolveFulfilledPeriodStart } = await import("./renewalFulfillments.js");
    return resolveFulfilledPeriodStart(userId);
  }
  return currentPeriodStart();
}

/** Resolve the paying workspace (subscription holder) + authoritative plan for a project.
 * Plan is taken from the owner's user record (source of truth), falling back to the
 * project's plan. Team members are attributed to the project owner's workspace. */
export async function resolveSubscription(
  projectId: number,
): Promise<{ userId: string | null; plan: string; effectivePlan: string } | null> {
  const [project] = await db
    .select({ plan: projectsTable.plan, ownerId: projectsTable.ownerId })
    .from(projectsTable)
    .where(eq(projectsTable.id, projectId));
  if (!project) return null;

  let plan = project.plan;
  let effectivePlan = plan;
  if (project.ownerId) {
    const [owner] = await db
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
      .where(eq(usersTable.id, project.ownerId));
    if (owner?.plan) {
      plan = owner.plan;
      effectivePlan = computeEffectivePlan(owner);
    }
  }
  return { userId: project.ownerId ?? null, plan, effectivePlan };
}

/** Grace window for `past_due` subscriptions before paid access is revoked. */
export const PAYMENT_GRACE_WINDOW_MS = 72 * 60 * 60 * 1000; // 72 hours

/** Sentinel effective plan meaning "no paid access right now" (cancelled, unpaid,
 *  expired, or past-due beyond grace). Unknown to PLAN_TIER_ORDER, so
 *  `meetsMinPlan` fails closed and quota consumers treat it as no plan. */
export const PLAN_INELIGIBLE = "ineligible";

/** Subscription fields needed to decide whether paid features are usable now. */
export interface SubscriptionSnapshot {
  plan: string;
  subscriptionStatus: string | null;
  subscriptionPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean | null;
  trialEndsAt: Date | null;
  subscriptionPastDueSince: Date | null;
  isOwner: boolean | null;
}

/**
 * Effective plan = the plan the holder is actually entitled to use right now,
 * accounting for subscription status, scheduled cancellation, billing-period
 * expiration, trial expiry and the past_due grace window. The platform owner is
 * always entitled to their recorded plan. Legacy holders with no status keep
 * their recorded plan (unchanged historical behaviour).
 */
export function computeEffectivePlan(s: SubscriptionSnapshot): string {
  if (s.isOwner) return s.plan;
  const status = s.subscriptionStatus;
  const now = Date.now();

  if (status === "trial") {
    if (s.trialEndsAt && s.trialEndsAt.getTime() <= now) return PLAN_INELIGIBLE;
    return "trial";
  }

  if (
    status === "cancelled" ||
    status === "canceled" ||
    status === "unpaid" ||
    status === "incomplete_expired" ||
    status === "incomplete" ||
    status === "paused" ||
    status === "expired"
  ) {
    return PLAN_INELIGIBLE;
  }

  if (status === "past_due") {
    if (s.subscriptionPastDueSince && now - s.subscriptionPastDueSince.getTime() > PAYMENT_GRACE_WINDOW_MS) {
      return PLAN_INELIGIBLE;
    }
    return s.plan; // within grace - keep current plan
  }

  // active / trialing / null (legacy) - keep the plan unless a scheduled
  // cancellation has reached its period end.
  if (s.cancelAtPeriodEnd && s.subscriptionPeriodEnd && s.subscriptionPeriodEnd.getTime() <= now) {
    return PLAN_INELIGIBLE;
  }

  return s.plan;
}

export type QuotaResult =
  | { allowed: true }
  | { allowed: false; message: string };

/**
 * Unified quota enforcement for all plan tiers.
 *
 * - trial     → delegates to consumeTrialQuota (lifetime caps, existing logic)
 * - paid plan → checks and atomically increments planUsageTable for the current
 *               calendar month; resets automatically each month
 * - unknown   → passes (fail-open for admin-set custom plans)
 */
export async function consumeQuota(
  projectId: number,
  feature: PlanFeature,
  amount = 1,
): Promise<QuotaResult> {
  const sub = await resolveSubscription(projectId);
  if (!sub) return { allowed: false, message: "Project not found" };

  // Admin and super_admin accounts bypass all quota enforcement so they can
  // test any feature without burning limits.
  if (sub.userId) {
    const [owner] = await db
      .select({ role: usersTable.role, isOwner: usersTable.isOwner })
      .from(usersTable)
      .where(eq(usersTable.id, sub.userId));
    if (owner && (owner.role === "admin" || owner.role === "super_admin" || owner.isOwner)) {
      return { allowed: true };
    }
  }

  const { effectivePlan } = sub;

  if (effectivePlan === PLAN_INELIGIBLE) {
    return {
      allowed: false,
      message:
        "Your subscription is not active. Reactivate your plan to continue generating content.",
    };
  }

  if (effectivePlan === "trial") return consumeTrialQuota(projectId, feature, amount);

  const planLimits = PLAN_LIMITS[effectivePlan as PaidPlan];
  // FAIL CLOSED: unknown/custom plans must not receive unrestricted generation.
  if (!planLimits) {
    return { allowed: false, message: "Your plan does not include this feature. Upgrade your plan to continue." };
  }
  const ownerUserId = sub.userId;
  if (!ownerUserId) {
    return { allowed: false, message: "This project has no subscription owner." };
  }

  const periodStart = await resolvePeriodStart(ownerUserId);
  // A mid-cycle upgrade prorates the current period's allowance. Every quota
  // resolver must honour that override so a later plan sync or page refresh can
  // never overwrite it with the full monthly limit.
  const limit = await resolveEffectiveLimit({
    userId: ownerUserId,
    feature,
    periodStart,
    fallback: planLimits[feature],
  });
  if (limit === null) return { allowed: true };
  const label = FEATURE_LABELS[feature];

  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(planUsageTable)
      .where(
        and(
          eq(planUsageTable.userId, ownerUserId),
          eq(planUsageTable.feature, feature),
          eq(planUsageTable.periodStart, periodStart),
        ),
      )
      .for("update");

    const current = existing?.count ?? 0;
    if (current + amount > limit) {
      const planLabel = effectivePlan.charAt(0).toUpperCase() + effectivePlan.slice(1);
      return {
        allowed: false,
        message: `Monthly limit reached: ${label} is limited to ${limit} per month on your ${planLabel} plan. Upgrade your plan to continue.`,
      } satisfies QuotaResult;
    }

    if (existing) {
      await tx
        .update(planUsageTable)
        .set({ count: current + amount })
        .where(eq(planUsageTable.id, existing.id));
    } else {
      await tx
        .insert(planUsageTable)
        .values({ userId: sub.userId, projectId, feature, count: amount, periodStart });
    }

    return { allowed: true } satisfies QuotaResult;
  });
}

/** Release a previously-reserved quota amount after a failed/cancelled request.
 * Decrements the workspace-scoped counter (or trial lifetime counter), floored at 0. */
export async function releaseQuota(
  projectId: number,
  feature: PlanFeature,
  amount = 1,
): Promise<void> {
  if (amount <= 0) return;
  const sub = await resolveSubscription(projectId);
  if (!sub) return;

  if (sub.plan === "trial") {
    const [row] = await db
      .select({ id: trialUsageTable.id })
      .from(trialUsageTable)
      .where(and(eq(trialUsageTable.projectId, projectId), eq(trialUsageTable.feature, feature)));
    if (!row) return;
    await db
      .update(trialUsageTable)
      .set({ count: sql<number>`GREATEST(${trialUsageTable.count} - ${amount}, 0)` })
      .where(eq(trialUsageTable.id, row.id));
    return;
  }

  if (!sub.userId) return;
  const periodStart = await resolvePeriodStart(sub.userId);
  const [row] = await db
    .select({ id: planUsageTable.id })
    .from(planUsageTable)
    .where(
      and(
        eq(planUsageTable.userId, sub.userId),
        eq(planUsageTable.feature, feature),
        eq(planUsageTable.periodStart, periodStart),
      ),
    );
  if (!row) return;
  await db
    .update(planUsageTable)
    .set({ count: sql<number>`GREATEST(${planUsageTable.count} - ${amount}, 0)` })
    .where(eq(planUsageTable.id, row.id));
}

/**
 * Creates a one-shot, idempotent refund handle for a quota reservation made by
 * the current request.
 *
 * A single failed generation can be caught by several handlers (provider error,
 * customer-facing AI error, image stage, ...). Every one of them calling
 * `releaseQuota` would decrement the allowance more than once, handing the
 * customer credits they never paid for. This handle guarantees the reservation
 * is released at most once per request; a client retry is a brand-new request
 * that reserves and (if it fails) refunds once, so retries can never mint
 * credits either.
 */
export function createQuotaRefund(projectId: number, feature: PlanFeature, amount = 1): () => Promise<void> {
  let released = false;
  return async () => {
    if (released || amount <= 0) return;
    released = true;
    try {
      await releaseQuota(projectId, feature, amount);
    } catch (err) {
      released = false; // allow a later attempt to retry the same single refund
      throw err;
    }
  };
}

/**
 * Returns how many units of a feature the project can still consume in the
 * current period, without modifying any counters.
 *
 * Returns Infinity for:
 *   - admins / super_admins (bypass all quotas)
 *   - features with null limit (unlimited)
 *   - unrecognised plans (fail-open)
 *
 * Returns 0 when the limit is already met or exceeded.
 */
export async function getQuotaRemaining(
  projectId: number,
  feature: PlanFeature,
): Promise<number> {
  const sub = await resolveSubscription(projectId);
  if (!sub) return 0;

  if (sub.userId) {
    const [owner] = await db
      .select({ role: usersTable.role, isOwner: usersTable.isOwner })
      .from(usersTable)
      .where(eq(usersTable.id, sub.userId));
    if (owner && (owner.role === "admin" || owner.role === "super_admin" || owner.isOwner)) {
      return Infinity;
    }
  }

  if (sub.effectivePlan === PLAN_INELIGIBLE) {
    return 0;
  }

  if (sub.effectivePlan === "trial") {
    if (TRIAL_LIMITS[feature as TrialFeature] == null) return Infinity;
    return getTrialRemaining(projectId, feature as TrialFeature);
  }

  const planLimits = PLAN_LIMITS[sub.effectivePlan as PaidPlan];
  if (!planLimits) return 0; // fail-closed for unknown plans
  if (!sub.userId) return 0;

  const periodStart = await resolvePeriodStart(sub.userId);
  const limit = await resolveEffectiveLimit({
    userId: sub.userId,
    feature,
    periodStart,
    fallback: planLimits[feature],
  });
  if (limit === null) return Infinity;

  const [row] = await db
    .select({ count: planUsageTable.count })
    .from(planUsageTable)
    .where(
      and(
        eq(planUsageTable.userId, sub.userId),
        eq(planUsageTable.feature, feature),
        eq(planUsageTable.periodStart, periodStart),
      ),
    );

  return Math.max(0, limit - (row?.count ?? 0));
}

// Video minutes display was removed - Promotional Videos (video_blueprints) is the
// public-facing metric. renderedVideoSecondsLimit always returns null (not displayed).

/**
 * Returns quota usage for a project - used by the frontend to display
 * usage bars and remaining quota.
 *
 * - trial projects: lifetime usage from trialUsageTable, limits from TRIAL_LIMITS
 * - paid projects:  current-month usage from planUsageTable, limits from PLAN_LIMITS
 * Also returns renderedVideoSeconds (sum of duration for completed renders).
 */
export async function getQuotaUsage(projectId: number): Promise<{
  plan: string;
  periodStart: Date | null;
  renderedVideoSeconds: number;
  renderedVideoSecondsLimit: number | null;
  usage: Record<string, { used: number; limit: number | null }>;
} | null> {
  const sub = await resolveSubscription(projectId);
  if (!sub) return null;

  const { plan, userId, effectivePlan } = sub;
  const isTrial = effectivePlan === "trial";
  const isIneligible = effectivePlan === PLAN_INELIGIBLE;
  const periodStart = isTrial ? null : await resolvePeriodStart(userId);

  // Workspace project ids for cross-project video-seconds aggregation.
  const projects = userId
    ? await db
        .select({ id: projectsTable.id })
        .from(projectsTable)
        .where(and(eq(projectsTable.ownerId, userId), isNull(projectsTable.deletedAt)))
    : [];
  const projectIds = projects.length ? projects.map((p) => p.id) : [projectId];

  const [quotaRows, videoSecRow] = await Promise.all([
    isTrial
      ? db
          .select({ feature: trialUsageTable.feature, count: trialUsageTable.count })
          .from(trialUsageTable)
          .where(eq(trialUsageTable.projectId, projectId))
      : isIneligible
        ? Promise.resolve([] as { feature: string; count: number }[])
        : db
            .select({ feature: planUsageTable.feature, count: planUsageTable.count })
            .from(planUsageTable)
            .where(
              and(
                eq(planUsageTable.userId, userId!),
                eq(planUsageTable.periodStart, periodStart!),
              ),
            ),
    db
      .select({ total: sum(videosTable.duration) })
      .from(videosTable)
      .where(
        and(
          inArray(videosTable.projectId, projectIds),
          eq(videosTable.renderStatus, "complete"),
        ),
      ),
  ]);

  const usageMap: Record<string, number> = {};
  for (const row of quotaRows) usageMap[row.feature] = row.count;

  const limits: Record<string, number | null> = isTrial
    ? TRIAL_LIMITS
    : isIneligible
      ? {}
      : (PLAN_LIMITS[effectivePlan as PaidPlan] ?? {});

  // Prorated in-period override (from a confirmed mid-cycle upgrade), if any.
  const override =
    !isTrial && !isIneligible && userId && periodStart
      ? await getPeriodEntitlement(userId, periodStart)
      : null;

  const usage: Record<string, { used: number; limit: number | null }> = {};
  for (const [feat, limit] of Object.entries(limits)) {
    let effectiveLimit = limit as number | null;
    const entry = override?.allowances?.[feat];
    if (entry) {
      effectiveLimit = entry.adjusted === null ? null : Math.floor(entry.adjusted as number);
    }
    usage[feat] = { used: usageMap[feat] ?? 0, limit: effectiveLimit };
  }

  const renderedVideoSeconds = parseInt(videoSecRow[0]?.total ?? "0", 10) || 0;

  return { plan, periodStart, renderedVideoSeconds, renderedVideoSecondsLimit: null, usage };
}


/**
 * Subscription-wide (billing-period) quota for a single feature, resolved by
 * user id rather than project id. Used by the video wallet to report the
 * authoritative monthly blueprint allocation / consumed / remaining.
 */
export async function getUserFeatureQuota(
  userId: string,
  plan: string,
  feature: PlanFeature,
): Promise<{ used: number; limit: number | null; remaining: number }> {
  if (plan === "trial") {
    const limit = TRIAL_LIMITS[feature as TrialFeature];
    const remaining = limit == null ? Infinity : limit;
    return { used: 0, limit: limit ?? null, remaining };
  }

  const planLimits = PLAN_LIMITS[plan as PaidPlan];
  if (!planLimits) return { used: 0, limit: null, remaining: 0 }; // fail-closed

  const periodStart = await resolvePeriodStart(userId);
  const limit = await resolveEffectiveLimit({
    userId,
    feature,
    periodStart,
    fallback: planLimits[feature],
  });
  if (limit === null) return { used: 0, limit: null, remaining: Infinity };

  const [row] = await db
    .select({ count: planUsageTable.count })
    .from(planUsageTable)
    .where(
      and(
        eq(planUsageTable.userId, userId),
        eq(planUsageTable.feature, feature),
        eq(planUsageTable.periodStart, periodStart),
      ),
    );

  const used = row?.count ?? 0;
  return { used, limit, remaining: Math.max(0, limit - used) };
}
