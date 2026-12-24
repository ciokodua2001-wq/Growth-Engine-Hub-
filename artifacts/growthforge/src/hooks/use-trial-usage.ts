import { useState, useEffect, useCallback } from "react";

export interface TrialUsage {
  analyses: number;
  competitors: number;
  personas: number;
  strategies: number;
  competitorReports?: number;
  socialPosts: number;
  emailCampaigns: number;
  videoBlueprints: number;
  images?: number;
  agentMessages: number;
  limits: {
    analyses: number;
    competitors: number;
    personas: number;
    strategies: number;
    competitorReports?: number;
    socialPosts: number;
    emailCampaigns: number;
    videoBlueprints: number;
    images?: number;
    agentMessages: number;
  };
}

// Final approved Trial Pack (must mirror artifacts/api-server/src/lib/trialLimits.ts).
export const TRIAL_LIMITS = {
  analyses: 1,
  competitors: 1,
  personas: 2,
  strategies: 1,
  socialPosts: 0,
  emailCampaigns: 0,
  videoBlueprints: 0,
  images: 2,
  agentMessages: 10,
};

export function useTrialUsage(projectId: number | null) {
  const [usage, setUsage] = useState<TrialUsage | null>(null);
  const [loading, setLoading] = useState(false);

  const refetch = useCallback(() => {
    if (!projectId) return;
    setLoading(true);
    fetch(`/api/trial/usage/${projectId}`)
      .then((r) => r.json())
      .then((data) => setUsage(data))
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [projectId]);

  useEffect(() => {
    refetch();
  }, [refetch]);

  return { usage, loading, refetch };
}
