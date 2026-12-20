import { describe, it, expect } from "vitest";
import { detectOnboarding, incidentFingerprint } from "../routes/support.js";

describe("support routing helpers", () => {
  it("detects personal-onboarding intent", () => {
    expect(detectOnboarding("I'd like personal onboarding please")).toBe(true);
    expect(detectOnboarding("Can I schedule an onboarding session?")).toBe(true);
    expect(detectOnboarding("How do I create a video?")).toBe(false);
  });
  it("fingerprints identical retries identically and distinct incidents differently", () => {
    expect(incidentFingerprint("I was charged twice")).toBe(incidentFingerprint("I was charged twice"));
    expect(incidentFingerprint("Refund for order ABC")).not.toBe(incidentFingerprint("Refund for order XYZ"));
  });
});
