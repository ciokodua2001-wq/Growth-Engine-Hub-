import { describe, it, expect } from "vitest";
import { CREDIT_BUNDLES, getBundleBySeconds } from "../lib/videoConfig.js";
import { shouldApplyStripeEvent } from "../webhookHandlers.js";

describe("video packs (CREDIT_BUNDLES)", () => {
  it("defines exactly the five approved packs", () => {
    expect(CREDIT_BUNDLES.map((b) => b.label)).toEqual([
      "Quick Boost",
      "Starter Boost",
      "Creator Pack",
      "Business Pack",
      "Agency Pack",
    ]);
    expect(CREDIT_BUNDLES.map((b) => b.seconds)).toEqual([60, 120, 300, 600, 1200]);
    expect(CREDIT_BUNDLES.map((b) => b.priceUsd)).toEqual([10, 19, 45, 85, 160]);
  });

  it("highlights Creator Pack (recommended) and Agency Pack (best value)", () => {
    const creator = CREDIT_BUNDLES.find((b) => b.label === "Creator Pack");
    const agency = CREDIT_BUNDLES.find((b) => b.label === "Agency Pack");
    expect(creator?.highlight).toBe("recommended");
    expect(agency?.highlight).toBe("best-value");
  });

  it("getBundleBySeconds resolves server-side by seconds only", () => {
    expect(getBundleBySeconds(300)?.priceUsd).toBe(45);
    expect(getBundleBySeconds(1200)?.priceUsd).toBe(160);
    expect(getBundleBySeconds(45)).toBeNull(); // old bundle removed
    expect(getBundleBySeconds(90)).toBeNull();
  });

  it("reports equivalent 15-second commercial counts", () => {
    expect(CREDIT_BUNDLES.map((b) => b.equivalent15s)).toEqual([4, 8, 20, 40, 80]);
  });
});

describe("Stripe out-of-order event guard", () => {
  const t = (s: number) => new Date(s * 1000);
  it("applies the first event", () => expect(shouldApplyStripeEvent(null, t(100))).toBe(true));
  it("applies a newer event", () => expect(shouldApplyStripeEvent(t(100), t(200))).toBe(true));
  it("drops an equal event", () => expect(shouldApplyStripeEvent(t(100), t(100))).toBe(false));
  it("drops an older (out-of-order) event", () => expect(shouldApplyStripeEvent(t(200), t(100))).toBe(false));
});
