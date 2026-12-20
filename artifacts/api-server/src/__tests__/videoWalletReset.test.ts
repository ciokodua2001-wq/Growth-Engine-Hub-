import { describe, it, expect } from "vitest";
import { needsMonthlyReset } from "../lib/videoWallet.js";

describe("needsMonthlyReset (idempotent video allowance)", () => {
  const mar1 = new Date(2025, 2, 1); // March 1
  const mar15 = new Date(2025, 2, 15); // same month, later day
  const apr1 = new Date(2025, 3, 1); // next month
  const jan1 = new Date(2026, 0, 1); // next year

  it("initial subscription: no prior reset is handled by caller (fresh wallet)", () => {
    // A fresh wallet has no lastResetAt; resetMonthlySecondsForUser creates it
    // with monthlySecondsUsed=0. Guard only governs an existing wallet.
    expect(needsMonthlyReset(mar1, mar1)).toBe(false);
  });

  it("ordinary update same month: does NOT reset", () => {
    expect(needsMonthlyReset(mar1, mar15)).toBe(false);
  });

  it("duplicate webhook same month: does NOT reset", () => {
    expect(needsMonthlyReset(mar1, mar1)).toBe(false);
    expect(needsMonthlyReset(mar15, mar15)).toBe(false);
  });

  it("genuine monthly renewal: rolls over to next month → resets", () => {
    expect(needsMonthlyReset(mar1, apr1)).toBe(true);
    expect(needsMonthlyReset(mar15, apr1)).toBe(true);
  });

  it("year boundary: resets", () => {
    expect(needsMonthlyReset(new Date(2025, 11, 31), jan1)).toBe(true);
  });

  it("upgrade/downgrade same month: does NOT reset consumed seconds", () => {
    // Plan change updates monthlyVideoSeconds but must preserve monthlySecondsUsed
    // until the month rolls over.
    expect(needsMonthlyReset(mar1, mar15)).toBe(false);
  });
});
