import { checkEncryptionKey } from "./tokenCrypto.js";
import {
  checkTextProviderReadiness,
  getActiveTextProvider,
  getTextProviderFallback,
  getTrialTextProvider,
} from "./textProviderConfig.js";
import { checkMinimaxRequirements } from "./minimaxRenderer.js";
import { isTurnstileEnabled } from "../middlewares/turnstile.js";
import { logger } from "./logger.js";

export interface RuntimeReadinessCheck {
  name: string;
  ok: boolean;
  /** Safe for logs and the internal readiness endpoint: env var NAMES, never values. */
  detail?: string;
}

export interface RuntimeReadinessResult {
  ok: boolean;
  checks: RuntimeReadinessCheck[];
}

/**
 * Mandatory runtime configuration validation.
 *
 * A deployment is NOT healthy for customers unless every billable generation
 * path has its provider credential AND its pricing configured. The WaveSpeed
 * pricing guard (lib/aiJson.ts) is intentionally fail-closed, so a missing
 * price silently breaks every free-trial feature in production - this check
 * turns that into a loud deploy-time/startup failure instead of a customer-facing
 * "pricing is not configured" error.
 *
 * Checks only report configuration NAMES; no secret or credential value is ever
 * returned or logged.
 */
export function checkRuntimeReadiness(): RuntimeReadinessResult {
  const checks: RuntimeReadinessCheck[] = [];

  const enc = checkEncryptionKey();
  checks.push({
    name: "token_encryption",
    ok: enc.ok,
    detail: enc.ok ? undefined : enc.reason,
  });

  // Free-trial text generation is locked to WaveSpeed, so its credential and
  // pricing are mandatory in every environment.
  const trialProvider = getTrialTextProvider();
  const trial = checkTextProviderReadiness(trialProvider);
  checks.push({
    name: `text_trial_${trialProvider}`,
    ok: trial.ok,
    detail: trial.ok ? undefined : trial.reason,
  });

  // Paid plans run on the active text provider (+ configured fallback).
  const activeProvider = getActiveTextProvider();
  const active = checkTextProviderReadiness(activeProvider);
  checks.push({
    name: `text_paid_${activeProvider}`,
    ok: active.ok,
    detail: active.ok ? undefined : active.reason,
  });

  const fallbackProvider = getTextProviderFallback(activeProvider);
  if (fallbackProvider) {
    const fallback = checkTextProviderReadiness(fallbackProvider);
    checks.push({
      name: `text_fallback_${fallbackProvider}`,
      ok: fallback.ok,
      detail: fallback.ok ? undefined : fallback.reason,
    });
  }

  // Video rendering (paid generation) - WaveSpeed AI key + storage bucket.
  const video = checkMinimaxRequirements();
  checks.push({
    name: "video_rendering",
    ok: video.ready,
    detail: video.ready ? undefined : `missing: ${video.missing.join(", ")}`,
  });

  // Turnstile fails closed when enabled: an enabled flag without a secret
  // would block every sign-in/sign-up.
  if (isTurnstileEnabled()) {
    const hasSecret = Boolean((process.env.TURNSTILE_SECRET_KEY ?? "").trim());
    checks.push({
      name: "turnstile",
      ok: hasSecret,
      detail: hasSecret ? undefined : "TURNSTILE_ENABLED=true but TURNSTILE_SECRET_KEY is not set",
    });
  }

  return { ok: checks.every((c) => c.ok), checks };
}

/** Log the readiness result at startup so a misconfigured deploy is loud in the journal. */
export function logRuntimeReadiness(context: string): RuntimeReadinessResult {
  const result = checkRuntimeReadiness();
  if (result.ok) {
    logger.info({ context }, "Runtime provider configuration ready");
  } else {
    const failed = result.checks.filter((c) => !c.ok);
    logger.error(
      { context, failed: failed.map((c) => ({ name: c.name, detail: c.detail })) },
      "Runtime provider configuration INCOMPLETE - customer generation will fail until fixed",
    );
  }
  return result;
}
