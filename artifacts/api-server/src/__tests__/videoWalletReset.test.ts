import { describe, it, expect } from "vitest";
import { needsMonthlyReset, shouldResetForPeriod } from "../lib/videoWallet.js";

describe("needsMonthlyReset (calendar fallback)", () => {
  const mar1 = new Date(2025, 2, 1);
  const mar15 = new Date(2025, 2, 15);
  const apr1 = new Date(2025, 3, 1);
  const jan1 = new Date(2026, 0, 1);

  it("ordinary update same month: does NOT reset", () => {
    expect(needsMonthlyReset(mar1, mar15)).toBe(false);
  });
  it("duplicate webhook same month: does NOT reset", () => {
    expect(needsMonthlyReset(mar1, mar1)).toBe(false);
  });
  it("genuine monthly renewal: next month resets", () => {
    expect(needsMonthlyReset(mar1, apr1)).toBe(true);
  });
  it("year boundary resets", () => {
    expect(needsMonthlyReset(new Date(2025, 11, 31), jan1)).toBe(true);
  });
  it("upgrade/downgrade same month: does NOT reset", () => {
    expect(needsMonthlyReset(mar1, mar15)).toBe(false);
  });
});

describe("shouldResetForPeriod (authoritative billing cycle)", () => {
  const dec29 = new Date(2025, 11, 29); // Dec 29
  const jan1 = new Date(2026, 0, 1); // Jan 1 (calendar month changed)

  it("does NOT reset when a routine Jan-1 event still reports the Dec-29 period start", () => {
    // A Dec-29 subscriber's billing cycle starts Dec 29. A routine Jan-1 update
    // still carries current_period_start = Dec 29, so it must NOT replenish
    // allowance even though the calendar month changed.
    expect(shouldResetForPeriod(dec29, dec29)).toBe(false);
  });

  it("resets on the genuine billing anniversary", () => {
    const anniversary = new Date(2026, 0, 29);
    expect(shouldResetForPeriod(dec29, anniversary)).toBe(true);
  });

  it("does NOT reset on duplicate delivery (identical period start)", () => {
    expect(shouldResetForPeriod(dec29, dec29)).toBe(false);
  });

  it("does NOT reset on out-of-order delivery (older period arrives late)", () => {
    expect(shouldResetForPeriod(jan1, dec29)).toBe(false);
  });

  it("resets on first known period when none recorded", () => {
    expect(shouldResetForPeriod(null, dec29)).toBe(true);
  });
});
