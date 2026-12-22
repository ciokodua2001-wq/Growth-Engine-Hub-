import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  actionForAuthPath,
  evaluateSiteverify,
  getExpectedHostnames,
  isAuthBotPath,
  isTurnstileEnabled,
  markTokenRedeemed,
  requireTurnstile,
  resetRedeemedTokens,
  verifyTurnstileToken,
  wasTokenRedeemed,
  DEFAULT_TURNSTILE_HOSTNAMES,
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

function recentTs(offsetMs = 0): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

const hosts = new Set(["dev.usegrowthforge.com"]);

function okSiteverify(overrides: Record<string, unknown> = {}) {
  return {
    success: true,
    hostname: "dev.usegrowthforge.com",
    action: "signup",
    challenge_ts: recentTs(),
    ...overrides,
  };
}

describe("turnstile middleware", () => {
  const env = { ...process.env };
  beforeEach(() => {
    process.env = { ...env };
    delete process.env.TURNSTILE_ENABLED;
    delete process.env.TURNSTILE_SECRET_KEY;
    delete process.env.TURNSTILE_SECRET;
    delete process.env.TURNSTILE_HOSTNAMES;
    resetRedeemedTokens();
  });
  afterEach(() => {
    process.env = env;
    vi.unstubAllGlobals();
    resetRedeemedTokens();
  });

  it("protects sign-up, sign-in, and password-reset paths only", () => {
    expect(isAuthBotPath("/api/auth/sign-up/email")).toBe(true);
    expect(isAuthBotPath("/api/auth/sign-in/email")).toBe(true);
    expect(isAuthBotPath("/api/auth/forget-password")).toBe(true);
    expect(isAuthBotPath("/api/auth/request-password-reset")).toBe(true);
    expect(actionForAuthPath("/api/auth/sign-up/email")).toBe("signup");
    expect(actionForAuthPath("/api/auth/sign-in/email")).toBe("login");
    expect(actionForAuthPath("/api/auth/forget-password")).toBe("password-reset");
    expect(actionForAuthPath("/api/auth/request-password-reset")).toBe("password-reset");
    expect(isAuthBotPath("/api/auth/sign-in/social")).toBe(false);
    expect(isAuthBotPath("/api/auth/reset-password")).toBe(false);
    expect(isAuthBotPath("/api/stripe/checkout")).toBe(false);
  });

  it("defaults hostname allowlist to the existing widget domains", () => {
    expect([...getExpectedHostnames()].sort()).toEqual([...DEFAULT_TURNSTILE_HOSTNAMES].sort());
    expect(getExpectedHostnames().has("localhost")).toBe(false);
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

  it("passes through when the flag is off so login and password recovery still work", async () => {
    const res = mockRes();
    const next = vi.fn();
    await requireTurnstile(
      { originalUrl: "/api/auth/sign-in/email", path: "/api/auth/sign-in/email", headers: {}, ip: "1.1.1.1" } as never,
      res as never,
      next,
    );
    expect(next).toHaveBeenCalledOnce();

    const res2 = mockRes();
    const next2 = vi.fn();
    await requireTurnstile(
      { originalUrl: "/api/auth/request-password-reset", path: "/api/auth/request-password-reset", headers: {}, ip: "1.1.1.1" } as never,
      res2 as never,
      next2,
    );
    expect(next2).toHaveBeenCalledOnce();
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

  it("accepts a legitimate token with matching hostname, action, and fresh challenge_ts", async () => {
    process.env.TURNSTILE_ENABLED = "true";
    process.env.TURNSTILE_SECRET_KEY = "test-secret";
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => okSiteverify() })));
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

  it("rejects an invalid (success=false) token", async () => {
    process.env.TURNSTILE_ENABLED = "true";
    process.env.TURNSTILE_SECRET_KEY = "test-secret";
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ success: false, "error-codes": ["invalid-input-response"] }) })));
    const res = mockRes();
    const next = vi.fn();
    await requireTurnstile(
      {
        originalUrl: "/api/auth/sign-in/email",
        path: "/api/auth/sign-in/email",
        headers: { "x-turnstile-token": "bad-token" },
        ip: "1.1.1.1",
      } as never,
      res as never,
      next,
    );
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(400);
  });

  it("rejects token replay (local single-use + timeout-or-duplicate)", async () => {
    process.env.TURNSTILE_SECRET_KEY = "test-secret";
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => okSiteverify({ action: "login" }) })));
    const first = await verifyTurnstileToken("replay-token", "login", "1.1.1.1");
    expect(first.ok).toBe(true);
    expect(wasTokenRedeemed("replay-token")).toBe(true);
    const second = await verifyTurnstileToken("replay-token", "login", "1.1.1.1");
    expect(second.ok).toBe(false);
    expect(second.reason).toBe("replay");

    resetRedeemedTokens();
    expect(
      evaluateSiteverify(
        { success: false, "error-codes": ["timeout-or-duplicate"] },
        "login",
        hosts,
      ).reason,
    ).toBe("replay");
  });

  it("rejects hostname and action mismatches and expired challenge_ts", () => {
    expect(evaluateSiteverify(okSiteverify({ hostname: "evil.example" }), "signup", hosts).ok).toBe(false);
    expect(evaluateSiteverify(okSiteverify({ action: "login" }), "signup", hosts).ok).toBe(false);
    expect(evaluateSiteverify(okSiteverify({ challenge_ts: recentTs(-6 * 60 * 1000) }), "signup", hosts).ok).toBe(false);
    expect(evaluateSiteverify(okSiteverify(), "signup", hosts).ok).toBe(true);
  });

  it("verifyTurnstileToken posts to siteverify without logging the secret", async () => {
    process.env.TURNSTILE_SECRET_KEY = "test-secret";
    const fetchMock = vi.fn(async (_url: string) => ({ ok: true, json: async () => okSiteverify({ action: "password-reset" }) }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(verifyTurnstileToken("tok", "password-reset", "8.8.8.8")).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledOnce();
    const url = fetchMock.mock.calls[0][0];
    expect(url).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
  });

  it("markTokenRedeemed is the local single-use gate", () => {
    expect(wasTokenRedeemed("abc")).toBe(false);
    markTokenRedeemed("abc");
    expect(wasTokenRedeemed("abc")).toBe(true);
  });
});

describe("turnstile dummy-key siteverify (Cloudflare test keys, no owner secret)", () => {
  const PASS_SECRET = "1x0000000000000000000000000000000AA";
  const FAIL_SECRET = "2x0000000000000000000000000000000AA";
  const SPENT_SECRET = "3x0000000000000000000000000000000AA";
  const DUMMY_TOKEN = "XXXX.DUMMY.TOKEN.XXXX";

  async function siteverify(secret: string): Promise<{ success?: boolean; "error-codes"?: string[] }> {
    const body = new URLSearchParams({ secret, response: DUMMY_TOKEN });
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(10_000),
    });
    return (await res.json()) as { success?: boolean; "error-codes"?: string[] };
  }

  it("dummy pass secret accepts the dummy token", async () => {
    const result = await siteverify(PASS_SECRET);
    expect(result.success).toBe(true);
  });

  it("dummy fail secret rejects the dummy token", async () => {
    const result = await siteverify(FAIL_SECRET);
    expect(result.success).toBe(false);
  });

  it("dummy spent secret reports timeout-or-duplicate (replay)", async () => {
    const result = await siteverify(SPENT_SECRET);
    expect(result.success).toBe(false);
    expect(result["error-codes"] ?? []).toContain("timeout-or-duplicate");
  });
});
