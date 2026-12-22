import { createHash } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { logger } from "../lib/logger.js";

/**
 * Configuration-controlled bot protection for email registration, sign-in,
 * and password reset. Follows Cloudflare Turnstile Spin canonical siteverify:
 * success === true, expected action, approved hostname, unspent token.
 *
 * Feature flag: TURNSTILE_ENABLED=true
 *   When unset/false, Turnstile is skipped. Honeypot rejection still applies.
 *   Do not enable until the owner has provisioned keys and confirmed login
 *   still works. This middleware never reads or logs secret values.
 *
 * Secret env (owner-provisioned, never committed):
 *   TURNSTILE_SECRET_KEY  (existing GrowthForge name)
 *   TURNSTILE_SECRET      (Spin alias; used only if the key above is empty)
 *
 * Hostname allowlist:
 *   TURNSTILE_HOSTNAMES   comma-separated override
 *   default: usegrowthforge.com, www.usegrowthforge.com, dev.usegrowthforge.com
 *   localhost is never in the default list.
 *
 * Google OAuth is not gated here.
 */

const PROTECTED: Record<string, string> = {
  "/api/auth/sign-up/email": "signup",
  "/api/auth/sign-in/email": "login",
  "/api/auth/forget-password": "password-reset",
  "/api/auth/request-password-reset": "password-reset",
};

export const DEFAULT_TURNSTILE_HOSTNAMES = [
  "usegrowthforge.com",
  "www.usegrowthforge.com",
  "dev.usegrowthforge.com",
] as const;

const TOKEN_MAX_LEN = 2048;
const TOKEN_MAX_AGE_MS = 5 * 60 * 1000;
const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export type SiteverifyResult = {
  success?: boolean;
  hostname?: string;
  action?: string;
  challenge_ts?: string;
  "error-codes"?: string[];
};

export function isTurnstileEnabled(): boolean {
  const raw = (process.env.TURNSTILE_ENABLED ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

export function normalizeAuthPath(urlPath: string): string {
  return (urlPath.split("?")[0] ?? urlPath).replace(/\/+$/, "") || "/";
}

export function isAuthBotPath(urlPath: string): boolean {
  return Object.prototype.hasOwnProperty.call(PROTECTED, normalizeAuthPath(urlPath));
}

export function actionForAuthPath(urlPath: string): string | null {
  return PROTECTED[normalizeAuthPath(urlPath)] ?? null;
}

export function getExpectedHostnames(): Set<string> {
  const raw = (process.env.TURNSTILE_HOSTNAMES ?? "").trim();
  if (raw) {
    return new Set(
      raw
        .split(",")
        .map((h) => h.trim().toLowerCase())
        .filter(Boolean),
    );
  }
  return new Set(DEFAULT_TURNSTILE_HOSTNAMES);
}

function secretFromEnv(): string {
  return (process.env.TURNSTILE_SECRET_KEY ?? process.env.TURNSTILE_SECRET ?? "").trim();
}

const redeemedTokens = new Map<string, number>();

function fingerprintToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function pruneRedeemed(now: number): void {
  for (const [key, exp] of redeemedTokens) {
    if (exp <= now) redeemedTokens.delete(key);
  }
}

/** True if this token was already accepted locally (defense in depth; Siteverify also consumes tokens). */
export function wasTokenRedeemed(token: string, now = Date.now()): boolean {
  pruneRedeemed(now);
  const exp = redeemedTokens.get(fingerprintToken(token));
  return typeof exp === "number" && exp > now;
}

export function markTokenRedeemed(token: string, now = Date.now()): void {
  pruneRedeemed(now);
  redeemedTokens.set(fingerprintToken(token), now + TOKEN_MAX_AGE_MS);
}

/** Test-only. */
export function resetRedeemedTokens(): void {
  redeemedTokens.clear();
}

export function evaluateSiteverify(
  result: SiteverifyResult,
  expectedAction: string,
  expectedHostnames: Set<string>,
  now = Date.now(),
): { ok: boolean; reason?: string } {
  const codes = result["error-codes"] ?? [];
  if (codes.includes("timeout-or-duplicate")) return { ok: false, reason: "replay" };
  if (result.success !== true) return { ok: false, reason: "unsuccessful" };
  if (result.action !== expectedAction) return { ok: false, reason: "action" };
  const host = (result.hostname ?? "").trim().toLowerCase();
  if (!host || !expectedHostnames.has(host)) return { ok: false, reason: "hostname" };
  if (!result.challenge_ts) return { ok: false, reason: "expired" };
  const ts = Date.parse(result.challenge_ts);
  if (!Number.isFinite(ts)) return { ok: false, reason: "expired" };
  if (now - ts > TOKEN_MAX_AGE_MS || ts > now + 60_000) return { ok: false, reason: "expired" };
  return { ok: true };
}

export async function verifyTurnstileToken(
  token: string,
  expectedAction: string,
  remoteIp?: string,
): Promise<{ ok: boolean; reason?: string }> {
  const secret = secretFromEnv();
  if (!secret) return { ok: false, reason: "misconfigured" };
  if (typeof token !== "string" || token.length === 0 || token.length > TOKEN_MAX_LEN) {
    return { ok: false, reason: "token" };
  }
  if (wasTokenRedeemed(token)) return { ok: false, reason: "replay" };

  const expectedHostnames = getExpectedHostnames();
  if (expectedHostnames.size === 0) return { ok: false, reason: "hostname" };

  let result: SiteverifyResult;
  try {
    const body = new URLSearchParams();
    body.set("secret", secret);
    body.set("response", token);
    if (remoteIp) body.set("remoteip", remoteIp);
    const res = await fetch(SITEVERIFY_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return { ok: false, reason: "siteverify" };
    result = (await res.json()) as SiteverifyResult;
  } catch {
    return { ok: false, reason: "siteverify" };
  }

  const verdict = evaluateSiteverify(result, expectedAction, expectedHostnames);
  if (!verdict.ok) return verdict;
  markTokenRedeemed(token);
  return { ok: true };
}

export async function requireTurnstile(req: Request, res: Response, next: NextFunction): Promise<void> {
  const path = req.originalUrl.split("?")[0] ?? req.path;
  const expectedAction = actionForAuthPath(path);
  if (!expectedAction) {
    next();
    return;
  }

  const honeypot = String(req.headers["x-gf-honeypot"] ?? "").trim();
  if (honeypot) {
    res.status(400).json({ error: "Unable to create this account." });
    return;
  }

  if (!isTurnstileEnabled()) {
    next();
    return;
  }

  if (!secretFromEnv()) {
    logger.error("TURNSTILE_ENABLED is set but TURNSTILE_SECRET_KEY is missing");
    res.status(503).json({ error: "Bot protection is misconfigured." });
    return;
  }

  const token = String(req.headers["x-turnstile-token"] ?? "").trim();
  try {
    const verdict = await verifyTurnstileToken(token, expectedAction, req.ip);
    if (!verdict.ok) {
      res.status(400).json({ error: "Bot check failed. Refresh the page and try again." });
      return;
    }
  } catch (err) {
    logger.warn({ err }, "Turnstile verification request failed");
    res.status(400).json({ error: "Bot check failed. Refresh the page and try again." });
    return;
  }
  next();
}
