import { describe, it, expect } from "vitest";
import { detectCritical } from "../routes/support.js";

describe("deterministic critical-incident detection", () => {
  it("detects duplicate charges", () => expect(detectCritical("I was charged twice for the same pack")).toBe("duplicate charge"));
  it("detects unauthorized transactions", () => expect(detectCritical("There is an unauthorized purchase on my account")).toBe("unauthorized transaction"));
  it("detects account compromise", () => expect(detectCritical("I think my account was hacked")).toBe("account compromise"));
  it("detects refund requests", () => expect(detectCritical("I'd like a refund please")).toBe("refund request"));
  it("detects missing purchased seconds", () => expect(detectCritical("My purchased video seconds are missing")).toBe("missing purchased video time"));
  it("does not flag routine questions", () => {
    expect(detectCritical("How much video time do I get on Growth?")).toBeNull();
    expect(detectCritical("How do I create a commercial?")).toBeNull();
  });
});
