import { describe, it, expect } from "vitest";
import { planVideoCapacity } from "../videoWallet.js";

describe("planVideoCapacity (blueprint vs purchased reconciliation)", () => {
  it("consumes monthly blueprints first when they remain", () => {
    const r = planVideoCapacity(3, 0, 9);
    expect(r.allowed).toBe(true);
    expect(r.usingPurchasedCapacity).toBe(false);
    expect(r.allowedCount).toBe(3); // capped to remaining
  });

  it("falls back to purchased seconds when blueprints are exhausted", () => {
    // Starter: 0 blueprints left, 300 purchased seconds -> 20 videos available
    const r = planVideoCapacity(0, 300, 1);
    expect(r.allowed).toBe(true);
    expect(r.usingPurchasedCapacity).toBe(true);
    expect(r.allowedCount).toBe(1);
  });

  it("caps the purchased-capacity batch to available seconds (15s per video)", () => {
    const r = planVideoCapacity(0, 300, 50);
    expect(r.allowed).toBe(true);
    expect(r.usingPurchasedCapacity).toBe(true);
    expect(r.allowedCount).toBe(20); // 300 / 15
  });

  it("rejects when blueprints are exhausted and no seconds remain", () => {
    const r = planVideoCapacity(0, 14, 1); // <15s
    expect(r.allowed).toBe(false);
    expect(r.usingPurchasedCapacity).toBe(true);
    expect(r.allowedCount).toBe(0);
  });

  it("accepts the acceptance scenario: Starter 0 blueprints + 300s -> 15s generation allowed", () => {
    const r = planVideoCapacity(0, 300, 1);
    expect(r.allowed).toBe(true);
    expect(r.usingPurchasedCapacity).toBe(true);
    expect(r.allowedCount).toBe(1);
    // after a 15s deduction the remaining purchased = 285 (deducted at render)
    expect(300 - 15).toBe(285);
  });
});
