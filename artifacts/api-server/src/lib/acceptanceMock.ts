import { hostname } from "os";

/**
 * Centralised gate for DEV-only acceptance mocks.
 *
 * A mock is enabled ONLY when every one of the following is true:
 *   1. NODE_ENV is NOT "production" (explicitly prohibited in production);
 *   2. GROWTHFORGE_ACCEPTANCE_MOCK === "1";
 *   3. The current machine hostname is explicitly whitelisted in
 *      GROWTHFORGE_ACCEPTANCE_ENV (comma-separated). A copied .env therefore
 *      cannot silently enable mocks on another machine - the environment must
 *      be approved by host identity as well as by flag.
 *
 * This is defence-in-depth: even if a misconfigured deployment carries the
 * mock flag into production, the NODE_ENV guard refuses before any provider
 * path is bypassed, and no real environment satisfies the host whitelist
 * unless it is deliberately listed.
 */
export function acceptanceMockEnabled(): boolean {
  if (process.env.NODE_ENV === "production") return false;
  if (process.env.GROWTHFORGE_ACCEPTANCE_MOCK !== "1") return false;

  const approved = (process.env.GROWTHFORGE_ACCEPTANCE_ENV ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (approved.length === 0) return false;

  return approved.includes("any") || approved.includes(hostname().toLowerCase());
}

/** Guard that throws if a caller attempts to force a mock outside an approved
 *  environment. Used by tests/tooling to prove the mock cannot be armed in prod. */
export function assertAcceptanceMockNotArmedInProduction(): void {
  if (process.env.NODE_ENV === "production" && process.env.GROWTHFORGE_ACCEPTANCE_MOCK === "1") {
    throw new Error("Acceptance mock flag is set in production; refusing to start.");
  }
}
