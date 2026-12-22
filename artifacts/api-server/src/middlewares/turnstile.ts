import type { NextFunction, Request, Response } from "express";
import { logger } from "../lib/logger.js";

/**
 * Configuration-controlled bot protection for email registration, sign-in,
 * and password reset.
 *
 * Feature flag: TURNSTILE_ENABLED=true
 *   When unset/false, Turnstile is skipped (DEV without Cloudflare keys).
 *   Honeypot rejection still applies.
 *
 * When enabled, TURNSTILE_SECRET_KEY must be set. Requests without a valid
 * x-turnstile-token fail closed.
 *
 * Google OAuth is not gated here.
 */

const PROTECTED = new Set([
  "/api/auth/sign-up/email",
  "/api/auth/sign-in/email",
  "/api/auth/forget-password",
  "/api/auth/request-password-reset",
]);

export function isTurnstileEnabled(): boolean {
  const raw = (process.env.TURNSTILE_ENABLED ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

export function isAuthBotPath(urlPath: string): boolean {
  const path = (urlPath.split("?")[0] ?? urlPath).replace(/\/+$/, "") || "/";
  return PROTECTED.has(path);
}

export async function verifyTurnstileToken(token: string, remoteIp?: string): Promise<boolean> {
  const secret = process.env.TURNSTILE_SECRET_KEY?.trim();
  if (!secret) return false;
  if (!token) return false;
  const body = new URLSearchParams();
  body.set("secret", secret);
  body.set("response", token);
  if (remoteIp) body.set("remoteip", remoteIp);
  const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!res.ok) return false;
  const data = (await res.json()) as { success?: boolean };
  return data.success === true;
}

export async function requireTurnstile(req: Request, res: Response, next: NextFunction): Promise<void> {
  const path = req.originalUrl.split("?")[0] ?? req.path;
  if (!isAuthBotPath(path)) {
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

  if (!process.env.TURNSTILE_SECRET_KEY?.trim()) {
    logger.error("TURNSTILE_ENABLED is set but TURNSTILE_SECRET_KEY is missing");
    res.status(503).json({ error: "Bot protection is misconfigured." });
    return;
  }

  const token = String(req.headers["x-turnstile-token"] ?? "").trim();
  try {
    const ok = await verifyTurnstileToken(token, req.ip);
    if (!ok) {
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
