import { describe, it, expect } from "vitest";
import { classifyIncident, detectCritical } from "../routes/support.js";

describe("classification precedence (past-tense incidents vs questions)", () => {
  it("immediately escalates past-tense charge incidents", () => {
    const why = classifyIncident("Why was I charged twice?");
    expect(why.level).toBe("critical");
    expect(why.reason).toBe("duplicate charge");
    expect(classifyIncident("I was charged twice").level).toBe("critical");
  });
  it("answers future/conditional questions with AI", () => {
    expect(classifyIncident("Will I be charged twice?").level).toBe("routine");
  });
  it("routes actionable refund requests to human review", () => {
    const c = classifyIncident("Can I get a refund for yesterday's purchase?");
    expect(c.level).toBe("human");
    expect(c.reason).toBe("refund request");
  });
  it("answers policy questions with AI", () => {
    expect(classifyIncident("What is your refund policy?").level).toBe("routine");
  });
  it("handles the full escalation table", () => {
    expect(classifyIncident("Please explain your refund policy").level).toBe("routine");
    expect(classifyIncident("How do I purchase additional seconds?").level).toBe("routine");
    expect(classifyIncident("I purchased seconds but never received them").level).toBe("human");
    expect(classifyIncident("I want a refund for yesterday's purchase").level).toBe("human");
    expect(classifyIncident("Someone has accessed my account").level).toBe("critical");
    expect(classifyIncident("I would like to speak to someone").level).toBe("human");
    expect(classifyIncident("I would like to speak to someone").priority).toBe("normal");
  });
  it("detectCritical stays backward-compatible", () => {
    expect(detectCritical("What is your refund policy?")).toBeNull();
    expect(detectCritical("I want a refund")).toBe("refund request");
    expect(detectCritical("I was charged twice")).toBe("duplicate charge");
  });
});
