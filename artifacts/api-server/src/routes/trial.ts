import { Router, type IRouter } from "express";
import { TRIAL_LIMITS, getTrialUsage } from "../lib/trialLimits.js";
import { requireUserId, loadOwnedProject } from "../lib/authz.js";

const router: IRouter = Router();

router.get("/trial/usage/:projectId", async (req, res): Promise<void> => {
  const projectId = parseInt(req.params.projectId, 10);
  if (isNaN(projectId)) {
    res.status(400).json({ error: "Invalid projectId" });
    return;
  }

  const userId = requireUserId(req, res);
  if (!userId) return;
  const project = await loadOwnedProject(userId, projectId);
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }

  try {
    const usageByFeature = Object.fromEntries(await getTrialUsage(projectId));

    res.json({
      analyses: usageByFeature.analysis ?? 0,
      competitors: usageByFeature.competitors ?? 0,
      personas: Math.min(usageByFeature.personas ?? 0, TRIAL_LIMITS.personas),
      strategies: usageByFeature.strategy ?? 0,
      competitorReports: usageByFeature.competitor_report ?? 0,
      socialPosts: usageByFeature.social_posts ?? 0,
      emailCampaigns: usageByFeature.email_campaigns ?? 0,
      videoBlueprints: usageByFeature.video_blueprints ?? 0,
      images: Math.min(usageByFeature.image_generation ?? 0, TRIAL_LIMITS.image_generation),
      agentMessages: usageByFeature.agent_messages ?? 0,
      limits: {
        analyses: TRIAL_LIMITS.analysis,
        competitors: TRIAL_LIMITS.competitors,
        personas: TRIAL_LIMITS.personas,
        strategies: TRIAL_LIMITS.strategy,
        competitorReports: TRIAL_LIMITS.competitor_report,
        socialPosts: TRIAL_LIMITS.social_posts,
        emailCampaigns: TRIAL_LIMITS.email_campaigns,
        images: TRIAL_LIMITS.image_generation,
        seoCoach: TRIAL_LIMITS.seo_watchdog,
        videoBlueprints: TRIAL_LIMITS.video_blueprints,
        agentMessages: TRIAL_LIMITS.agent_messages,
      },
    });
  } catch (err) {
    req.log.error({ err }, "Error fetching trial usage");
    res.status(500).json({ error: "Internal server error" });
  }
});

export default router;
