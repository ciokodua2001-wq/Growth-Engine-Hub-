import { describe, it, expect } from "vitest";
import { generateOAuthState, hashState, encryptToken, decryptToken } from "../lib/googleCalendar.js";

describe("Google Calendar OAuth security primitives", () => {
  it("state is cryptographically random (64 hex chars) and unique per call", () => {
    const a = generateOAuthState();
    const b = generateOAuthState();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(b).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
  });

  it("hashState is deterministic and never returns the raw state", () => {
    const s = generateOAuthState();
    expect(hashState(s)).toBe(hashState(s));
    expect(hashState(s)).not.toBe(s);
    expect(hashState(s)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("tokens round-trip through AES-256-GCM encryption", () => {
    const token = "ya29.a0abc.refresh_token_xyz123";
    const enc = encryptToken(token);
    expect(enc).not.toContain(token);
    expect(decryptToken(enc)).toBe(token);
  });

  it("each encryption produces a unique ciphertext (random IV)", () => {
    const t = "same-plaintext";
    expect(encryptToken(t)).not.toBe(encryptToken(t));
  });
});
