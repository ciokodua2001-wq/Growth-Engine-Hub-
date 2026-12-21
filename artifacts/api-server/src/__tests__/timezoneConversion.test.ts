import { describe, it, expect } from "vitest";

/**
 * Regression: the concierge must use current IANA/ICU data for the 2026
 * permanent-time changes. Alberta adopted permanent UTC-6 (Alberta Time) from
 * Nov 2026 and British Columbia permanent UTC-7 from Mar 2026 - so winter
 * offsets must NOT regress to the old MST/PST values.
 *
 * Instant under test: 2026-12-22T17:00:00Z (a winter date after both changes).
 */
const INSTANT = "2026-12-22T17:00:00.000Z";

function hourInTz(iso: string, tz: string): number {
  const h = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", hour12: false }).format(new Date(iso));
  return parseInt(h, 10);
}

describe("concierge timezone conversion (current IANA data)", () => {
  it("renders Edmonton as UTC-6 (permanent Alberta Time), not MST -7", () => {
    // 17:00 UTC -> 11:00 Edmonton (UTC-6)
    expect(hourInTz(INSTANT, "America/Edmonton")).toBe(11);
  });

  it("renders Vancouver as UTC-7 (permanent Pacific), not PST -8", () => {
    // 17:00 UTC -> 10:00 Vancouver (UTC-7)
    expect(hourInTz(INSTANT, "America/Vancouver")).toBe(10);
  });

  it("renders Toronto as UTC-5 (winter EST)", () => {
    expect(hourInTz(INSTANT, "America/Toronto")).toBe(12);
  });

  it("renders Lagos as UTC+1", () => {
    expect(hourInTz(INSTANT, "Africa/Lagos")).toBe(18);
  });

  it("renders London as UTC+0 (winter GMT)", () => {
    expect(hourInTz(INSTANT, "Europe/London")).toBe(17);
  });
});
