import { describe, it, expect } from "vitest";
import { normalizeRelayDraftState } from "../relay/store.js";

describe("normalizeRelayDraftState", () => {
  it("treats an empty object draft as no draft (project 89 blank-page regression)", () => {
    expect(normalizeRelayDraftState({})).toBeNull();
  });

  it("treats null / undefined / primitives / arrays as no draft", () => {
    expect(normalizeRelayDraftState(null)).toBeNull();
    expect(normalizeRelayDraftState(undefined)).toBeNull();
    expect(normalizeRelayDraftState("draft")).toBeNull();
    expect(normalizeRelayDraftState(42)).toBeNull();
    expect(normalizeRelayDraftState([])).toBeNull();
  });

  it("keeps a valid draft intact", () => {
    const stored = { caption: "Big news", variants: { linkedin: { caption: "LI copy" } } };
    expect(normalizeRelayDraftState(stored)).toEqual(stored);
  });

  it("completes a draft that has a caption but no variants map", () => {
    expect(normalizeRelayDraftState({ caption: "Salvage me" })).toEqual({
      caption: "Salvage me",
      variants: {},
    });
  });

  it("replaces a non-object variants value with an empty map", () => {
    expect(normalizeRelayDraftState({ caption: "Hi", variants: "nope" })).toEqual({
      caption: "Hi",
      variants: {},
    });
    expect(normalizeRelayDraftState({ caption: "Hi", variants: [] })).toEqual({
      caption: "Hi",
      variants: {},
    });
  });

  it("preserves a valid asset reference", () => {
    const draft = normalizeRelayDraftState({
      caption: "",
      variants: {},
      asset: { id: "abc", mime: "image/png", kind: "image", size: 10 },
    });
    expect(draft?.asset).toEqual({ id: "abc", mime: "image/png", kind: "image", size: 10 });
  });

  it("treats a draft whose caption is not a string as no draft", () => {
    expect(normalizeRelayDraftState({ caption: 123, variants: {} })).toBeNull();
  });
});