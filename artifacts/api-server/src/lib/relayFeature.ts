/**
 * Relay v0.2.12 Publishing Hub feature gate.
 *
 * Off by default everywhere. Enabled for authorized DEV testers only via
 * RELAY_PUBLISHING_ENABLED (+ optional comma-separated RELAY_PUBLISHING_TESTER_IDS)
 * until the owner approves a broader rollout. Live provider publication has its
 * own separate switch (RELAY_LIVE_PUBLISH) and is never enabled implicitly.
 */
export interface RelayFeatureEnv {
  RELAY_PUBLISHING_ENABLED?: string;
  RELAY_PUBLISHING_TESTER_IDS?: string;
  RELAY_LIVE_PUBLISH?: string;
  RELAY_YOUTUBE_PUBLIC_ENABLED?: string;
  RELAY_YOUTUBE_TESTER_IDS?: string;
}

function flag(value: string | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

/** Whether the Relay Publishing Hub UI/API is available to this user. */
export function isRelayPublishingEnabled(userId: string | null | undefined, env: RelayFeatureEnv = process.env as RelayFeatureEnv): boolean {
  const enabled = flag(env.RELAY_PUBLISHING_ENABLED);
  if (!enabled || enabled === "false" || enabled === "off" || enabled === "0") return false;
  if (enabled === "true" || enabled === "all" || enabled === "1") return true;
  // Otherwise a comma-separated allowlist of tester user ids.
  if (!userId) return false;
  return enabled.split(",").map(s => s.trim()).filter(Boolean).includes(userId);
}

/** Whether simulated (no provider calls) publishing is permitted at all. */
export function isRelaySimulationAllowed(userId: string | null | undefined, env: RelayFeatureEnv = process.env as RelayFeatureEnv): boolean {
  return isRelayPublishingEnabled(userId, env);
}

/** Whether real provider publication (explicit tester activation + owner approval) is on. */
export function isRelayLivePublishEnabled(env: RelayFeatureEnv = process.env as RelayFeatureEnv): boolean {
  const live = flag(env.RELAY_LIVE_PUBLISH);
  return live === "true" || live === "1" || live === "on";
}

/** Whether live publication is permitted for this specific user. */
export function canRelayLivePublish(userId: string | null | undefined, env: RelayFeatureEnv = process.env as RelayFeatureEnv): boolean {
  return isRelayLivePublishEnabled(env) && isRelayPublishingEnabled(userId, env);
}

/**
 * Temporary public-access switch for YouTube while Google OAuth / API approval
 * is pending. Fail-closed: public YouTube access is off unless explicitly
 * enabled ("true" / "1" / "on").
 */
export function isYoutubePublicEnabled(env: RelayFeatureEnv = process.env as RelayFeatureEnv): boolean {
  const value = flag(env.RELAY_YOUTUBE_PUBLIC_ENABLED);
  return value === "true" || value === "1" || value === "on";
}

/** Internal testers (and delegated verification reviewers) retain full YouTube access. */
export function isYoutubeTester(userId: string | null | undefined, env: RelayFeatureEnv = process.env as RelayFeatureEnv): boolean {
  if (!userId) return false;
  const list = (env.RELAY_YOUTUBE_TESTER_IDS ?? "").split(",").map(s => s.trim()).filter(Boolean);
  return list.includes(userId);
}

/** Whether this user may see/use the YouTube integration right now. */
export function canUseYoutube(userId: string | null | undefined, env: RelayFeatureEnv = process.env as RelayFeatureEnv): boolean {
  return isYoutubePublicEnabled(env) || isYoutubeTester(userId, env);
}
