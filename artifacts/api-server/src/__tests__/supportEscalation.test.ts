import { describe, it, expect } from "vitest";
import { classifyIncident, detectCritical } from "../routes/support.js";

describe("intent-aware incident classification", () => {
  it("treats informational policy questions as routine", () => {
    expect(classifyIncident("What is your refund policy?").level).toBe("routine");
    expect(classifyIncident("How much does the Growth plan cost?").level).toBe("routine");
    expect(classifyIncident("How do I create a commercial?").level).toBe("routine");
  });
  it("classifies actionable refund requests as human review (not critical)", () => {
    const c = classifyIncident("I want a refund for yesterday's purchase");
    expect(c.level).toBe("human");
    expect(c.reason).toBe("refund request");
  });
  it("classifies genuine duplicate charges as critical", () => {
    const c = classifyIncident("I was charged twice for the same pack");
    expect(c.level).toBe("critical");
    expect(c.reason).toBe("duplicate charge");
  });
  it("classifies missing purchased seconds as human review", () => {
    const c = classifyIncident("My purchased video seconds are missing");
    expect(c.level).toBe("human");
    expect(c.reason).toBe("missing purchased video time");
  });
  it("classifies account compromise as critical", () => {
    expect(classifyIncident("I think my account was hacked").level).toBe("critical");
  });
  it("detectCritical stays backward-compatible (non-null for human/critical)", () => {
    expect(detectCritical("What is your refund policy?")).toBeNull();
    expect(detectCritical("I want a refund")).toBe("refund request");
    expect(detectCritical("I was charged twice")).toBe("duplicate charge");
  });
});
