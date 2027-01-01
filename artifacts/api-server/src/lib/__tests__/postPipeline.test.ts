import { describe, it, expect } from "vitest";
import { mergeRecipe, recipeHash, readState, PIPELINE_ORDER, PlacementRequiredError } from "../postPipeline.js";

const logo = { assetId: 42, x: 0.8, y: 0.8, scale: 0.2 };
const captions = { preset: "clean" as const, x: 0.5, y: 0.85, scale: 1 };
const endCard = { durationSec: 3, style: null, headline: "The world your classroom", cta: "Start learning", website: "ng.quantivarian.com", logoScale: 1.4 };

describe("post-processing recipe", () => {
  it("accumulates enhancements applied in any order into one identical recipe", () => {
    const a = mergeRecipe(mergeRecipe(mergeRecipe({}, { logo }), { captions }), { endCard } as never);
    const b = mergeRecipe(mergeRecipe(mergeRecipe({}, { endCard } as never), { captions }), { logo });
    const c = mergeRecipe(mergeRecipe(mergeRecipe({}, { captions }), { endCard } as never), { logo });

    expect(a).toEqual(b);
    expect(b).toEqual(c);
    // Same recipe => same options fingerprint => the export is served, not re-encoded.
    expect(recipeHash(a)).toBe(recipeHash(b));
    expect(recipeHash(b)).toBe(recipeHash(c));
    expect(Object.keys(a).sort()).toEqual(["captions", "endCard", "logo"]);
  });

  it("replaces a step instead of stacking a second one", () => {
    const once = mergeRecipe({}, { logo });
    const twice = mergeRecipe(once, { logo: { scale: 0.3 } });
    expect(twice.logo).toEqual({ ...logo, scale: 0.3 });
    expect(twice.logo!.assetId).toBe(42); // untouched fields survive a partial patch
    expect(recipeHash(twice)).not.toBe(recipeHash(once));
  });

  it("removes a step without disturbing the others", () => {
    const full = mergeRecipe(mergeRecipe({}, { logo }), { captions });
    const noLogo = mergeRecipe(full, { logo: null });
    expect(noLogo.logo).toBeUndefined();
    expect(noLogo.captions).toEqual(captions);
    expect(recipeHash(full)).not.toBe(recipeHash(noLogo));
  });

  it("executes steps in one canonical order regardless of when they were added", () => {
    expect([...PIPELINE_ORDER]).toEqual(["captions", "logo", "endCard"]);
  });

  it("applies the end-card logo size independently of its other settings", () => {
    const small = mergeRecipe({}, { endCard: { ...endCard, logoScale: 1 } as never });
    const big = mergeRecipe({}, { endCard: { ...endCard, logoScale: 2 } as never });
    expect(big.endCard!.headline).toBe(small.endCard!.headline);
    expect(big.endCard!.logoScale).toBe(2);
    expect(recipeHash(small)).not.toBe(recipeHash(big));
  });

  it("reads back what was persisted", () => {
    const recipe = mergeRecipe({}, { logo });
    const state = readState({
      postEnhancements: { version: 7, recipe, exportHash: "abc", exportAssemblyId: 12 },
      postEnhancementsVersion: 7,
    });
    expect(state.version).toBe(7);
    expect(state.recipe.logo).toEqual(logo);
    expect(state.exportHash).toBe("abc");
    expect(state.exportAssemblyId).toBe(12);
  });

  it("refuses to invent a logo or caption placement - that is the user's call", () => {
    // A client that sends only an assetId (or a caption preset) is asking the
    // pipeline to pick where to burn it. It must refuse instead of defaulting
    // to some spot the customer never chose.
    expect(() => mergeRecipe({}, { logo: { assetId: 7 } })).toThrow(PlacementRequiredError);
    expect(() => mergeRecipe({}, { logo: { assetId: 7, x: 0.5 } })).toThrow(PlacementRequiredError);
    expect(() => mergeRecipe({}, { captions: { preset: "clean" } })).toThrow(PlacementRequiredError);
    expect(() => mergeRecipe({}, { captions: {} })).toThrow();

    // The user's own placement is accepted exactly as given.
    const placed = mergeRecipe({}, { logo: { assetId: 7, x: 0.2, y: 0.15, scale: 0.35 } });
    expect(placed.logo).toEqual({ assetId: 7, x: 0.2, y: 0.15, scale: 0.35 });

    // Re-applying settings to a logo the user already placed keeps THEIR spot.
    const moved = mergeRecipe(placed, { logo: { assetId: 9 } });
    expect(moved.logo).toEqual({ assetId: 9, x: 0.2, y: 0.15, scale: 0.35 });

    // Removing a step still works.
    expect(mergeRecipe(placed, { logo: null }).logo).toBeUndefined();
  });
});
