import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  isAuthBotPath,
  isTurnstileEnabled,
  requireTurnstile,
  verifyTurnstileToken,
} from "../middlewares/turnstile.js";

function mockRes() {
  const res: {
    statusCode?: number;
    body?: unknown;
    status: (n: number) => typeof res;
    json: (b: unknown) => typeof res;
  } = {
    status(n) {
      this.statusCode = n;
      return this;
    },
    json(b) {
      this.body = b;
      return this;
    },
  };
  return res;
}

describe("turnstile middleware", () => {
  const env = { ...process.env };
  beforeEach(() => {
    process.env = { ...env };
    delete process.env.TURNSTILE_ENABLED;
    delete process.env.TURNSTILE_SECRET_KEY;
  });
  afterEach(() => {
    process.env = env;
    vi.unstubAllGlobals();
  });

  it("protects sign-up, sign-in, and password-reset paths only", () => {
    expect(isAuthBotPath("/api/auth/sign-up/email")).toBe(true);
    expect(isAuthBotPath("/api/auth/sign-in/email")).toBe(true);
    expect(isAuthBotPath("/api/auth/forget-password")).toBe(true);
    expect(isAuthBotPath("/api/auth/sign-in/social")).toBe(false);
    expect(isAuthBotPath("/api/stripe/checkout")).toBe(false);
  });

  it("feature flag is off unless TURNSTILE_ENABLED is true", () => {
    expect(isTurnstileEnabled()).toBe(false);
    process.env.TURNSTILE_ENABLED = "true";
    expect(isTurnstileEnabled()).toBe(true);
  });

  it("rejects a filled honeypot even when Turnstile is disabled", async () => {
    const res = mockRes();
    const next = vi.fn();
    await requireTurnstile(
      { originalUrl: "/api/auth/sign-up/email", path: "/api/auth/sign-up/email", headers: { "x-gf-honeypot": "http://spam.test" }, ip: "1.1.1.1" } as never,
      res as never,
      next,
    );
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(400);
  });

  it("passes through when the flag is off and no honeypot is set", async () => {
    const res = mockRes();
    const next = vi.fn();
    await requireTurnstile(
      { originalUrl: "/api/auth/sign-up/email", path: "/api/auth/sign-up/email", headers: {}, ip: "1.1.1.1" } as never,
      res as never,
      next,
    );
    expect(next).toHaveBeenCalledOnce();
  });

  it("fails closed when enabled without a secret", async () => {
    process.env.TURNSTILE_ENABLED = "true";
    const res = mockRes();
    const next = vi.fn();
    await requireTurnstile(
      { originalUrl: "/api/auth/sign-up/email", path: "/api/auth/sign-up/email", headers: {}, ip: "1.1.1.1" } as never,
      res as never,
      next,
    );
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(503);
  });

  it("rejects a missing token when enabled with a secret", async () => {
    process.env.TURNSTILE_ENABLED = "true";
    process.env.TURNSTILE_SECRET_KEY = "test-secret";
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ success: false }) })));
    const res = mockRes();
    const next = vi.fn();
    await requireTurnstile(
      { originalUrl: "/api/auth/sign-up/email", path: "/api/auth/sign-up/email", headers: {}, ip: "1.1.1.1" } as never,
      res as never,
      next,
    );
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(400);
  });

  it("accepts a Cloudflare-verified token", async () => {
    process.env.TURNSTILE_ENABLED = "true";
    process.env.TURNSTILE_SECRET_KEY = "test-secret";
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ success: true }) })));
    const res = mockRes();
    const next = vi.fn();
    await requireTurnstile(
      {
        originalUrl: "/api/auth/sign-up/email",
        path: "/api/auth/sign-up/email",
        headers: { "x-turnstile-token": "ok-token" },
        ip: "1.1.1.1",
      } as never,
      res as never,
      next,
    );
    expect(next).toHaveBeenCalledOnce();
  });

  it("verifyTurnstileToken posts to siteverify", async () => {
    process.env.TURNSTILE_SECRET_KEY = "test-secret";
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ success: true }) }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(verifyTurnstileToken("tok", "8.8.8.8")).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledOnce();
    const url = fetchMock.mock.calls[0][0];
    expect(url).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
  });
});
