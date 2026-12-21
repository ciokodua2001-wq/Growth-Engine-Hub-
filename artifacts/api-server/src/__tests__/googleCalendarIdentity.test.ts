import { describe, it, expect, afterEach, vi } from "vitest";
import { fetchCalendarProfile, assertExpectedAccount } from "../lib/googleCalendar.js";

const origFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = origFetch; });

function mockFetch(status: number, body: unknown) {
  globalThis.fetch = vi.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response);
}

describe("Google identity verification (OIDC UserInfo)", () => {
  it("successful identity retrieval returns email + sub + verified", async () => {
    mockFetch(200, { email: "onboarding@usegrowthforge.com", email_verified: true, sub: "1172abc" });
    const id = await fetchCalendarProfile("tok");
    expect(id).toEqual({ email: "onboarding@usegrowthforge.com", emailVerified: true, sub: "1172abc" });
  });

  it("sends the access token via Authorization Bearer header", async () => {
    mockFetch(200, { email: "a@b.co", email_verified: true, sub: "s" });
    await fetchCalendarProfile("SECRET_TOKEN");
    const fn = globalThis.fetch as ReturnType<typeof vi.fn>;
    const [url, init] = fn.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://openidconnect.googleapis.com/v1/userinfo");
    expect(init.headers).toEqual({ Authorization: "Bearer SECRET_TOKEN" });
  });

  it("expired/invalid token (401/403) throws", async () => {
    mockFetch(401, {});
    await expect(fetchCalendarProfile("tok")).rejects.toThrow(/expired or invalid/i);
  });

  it("provider error (500) throws, never returns identity", async () => {
    mockFetch(500, {});
    await expect(fetchCalendarProfile("tok")).rejects.toThrow(/HTTP 500/);
  });

  it("unverified email throws", async () => {
    mockFetch(200, { email: "a@b.co", email_verified: false, sub: "s" });
    await expect(fetchCalendarProfile("tok")).rejects.toThrow(/not verified/i);
  });

  it("missing subject throws", async () => {
    mockFetch(200, { email: "a@b.co", email_verified: true });
    await expect(fetchCalendarProfile("tok")).rejects.toThrow(/incomplete/i);
  });

  it("assertExpectedAccount rejects wrong account and allows expected", () => {
    expect(() => assertExpectedAccount("other@gmail.com", "onboarding@usegrowthforge.com")).toThrow(/does not match/);
    expect(() => assertExpectedAccount("onboarding@usegrowthforge.com", "onboarding@usegrowthforge.com")).not.toThrow();
  });
});
