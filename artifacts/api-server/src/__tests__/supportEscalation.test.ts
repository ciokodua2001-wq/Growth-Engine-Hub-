import { describe, it, expect } from "vitest";
import { classifyIncident, detectCritical } from "../routes/support.js";

describe("intent-aware incident classification (solo-founder escalation table)", () => {
  it("answers routine policy/pricing questions with AI (no alert)", () => {
    expect(classifyIncident("Please explain your refund policy").level).toBe("routine");
    expect(classifyIncident("Will I be charged twice?").level).toBe("routine");
    expect(classifyIncident("How do I purchase additional seconds?").level).toBe("routine");
    expect(classifyIncident("How much does the Growth plan cost?").level).toBe("routine");
  });
  it("immediately escalates genuine critical incidents", () => {
    expect(classifyIncident("I was charged twice").level).toBe("critical");
    expect(classifyIncident("Someone has accessed my account").level).toBe("critical");
    expect(classifyIncident("I think my account was hacked").level).toBe("critical");
  });
  it("routes actionable requests to human review at high priority", () => {
    const refund = classifyIncident("I want a refund for yesterday's purchase");
    expect(refund.level).toBe("human");
    expect(refund.reason).toBe("refund request");
    expect(refund.priority).toBe("high");

    const missing = classifyIncident("I purchased seconds but never received them");
    expect(missing.level).toBe("human");
    expect(missing.reason).toBe("missing purchased video time");
    expect(missing.priority).toBe("high");
  });
  it("routes explicit human requests to the standard queue at normal priority", () => {
    const c = classifyIncident("I would like to speak to someone");
    expect(c.level).toBe("human");
    expect(c.reason).toBe("explicit human request");
    expect(c.priority).toBe("normal");
  });
  it("detectCritical stays backward-compatible", () => {
    expect(detectCritical("What is your refund policy?")).toBeNull();
    expect(detectCritical("I want a refund")).toBe("refund request");
    expect(detectCritical("I was charged twice")).toBe("duplicate charge");
  });
});
