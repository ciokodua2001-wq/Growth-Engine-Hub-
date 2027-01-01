import { describe, it, expect } from "vitest";
import { deriveHeadlineLines, detectCtaIntent, localizedCta } from "../endCardCopy.js";
import sharp from "sharp";
import * as __dc from "../endCardDesign.js";
import {
  normalizeEndCardOptions,
  clampEndCardDuration,
  deriveEndCardContent,
  deriveHeadline,
  deriveCta,
  deriveWebsite,
  derivePalette,
  deriveBrandName,
  normalizeEndCardOptions as normalizeOpts,
  contrastRatio,
  buildEndCardLayout,
  layoutHasOverlap,
  renderEndCardPng,
  mergeEndCardIntoPlan,
  designEndCard,
  prepareEndCardLogo,
} from "../endCard.js";
import { renderDesignFrame } from "../endCardDesign.js";

const baseOptions = normalizeEndCardOptions({});

describe("end card options", () => {
  it("is ON by default so a commercial never ends on a blank frame", () => {
    expect(normalizeEndCardOptions(undefined).enabled).toBe(true);
    expect(normalizeEndCardOptions({}).enabled).toBe(true);
    expect(normalizeEndCardOptions({ headline: "  Custom  " }).headline).toBe("Custom");
  });

  it("can be explicitly disabled", () => {
    expect(normalizeEndCardOptions({ enabled: false }).enabled).toBe(false);
  });

  it("clamps duration to 1.5-6s and snaps to half seconds", () => {
    expect(clampEndCardDuration(0)).toBe(1.5);
    expect(clampEndCardDuration(99)).toBe(6);
    expect(clampEndCardDuration(3.3)).toBe(3.5);
    expect(clampEndCardDuration(undefined)).toBe(3);
  });
});

describe("content derivation from business intelligence", () => {
  const analysis = {
    projectName: "Quantivarian",
    websiteUrl: "https://ng.quantivarian.com/",
    brandingAccentColor: "#1f6feb",
    uniqueValueProposition: "Interactive exam preparation that adapts to every learner. Trusted by 10,000 students.",
    brandPositioning: "Nigeria's most affordable digital learning platform",
    businessSummary: "An edtech company offering courses and mock exams.",
    industry: "Edtech",
    purchaseTriggers: "Students book a free trial class before subscribing.",
  };

  it("derives brand name, headline, CTA and website without any customer input", () => {
    const c = deriveEndCardContent(analysis, baseOptions);
    expect(c.brandName).toBe("Quantivarian");
    // Headline is the strongest short phrase, not the whole value proposition.
    expect(c.headlineLines.line1).toBe("Adapts to every learner");
    expect(c.headlineLines.line2).toBeNull();
    expect(c.cta).toBe("Book now");
    expect(c.website).toBe("ng.quantivarian.com");
    expect(c.overridden).toEqual({ headline: false, cta: false, website: false });
  });

  it("falls back through positioning and summary when the UVP is missing", () => {
    expect(deriveHeadline({ brandPositioning: "Premium dental care in Lekki" })).toBe("Premium dental care in Lekki");
    expect(deriveHeadline({ businessSummary: "We build solar installations. Since 2010." })).toBe("We build solar installations");
  });

  it("never produces an empty headline even with no analysis at all", () => {
    const c = deriveEndCardContent({ projectName: "Acme" }, baseOptions);
    expect(c.headline.length).toBeGreaterThan(0);
    expect(c.cta.length).toBeGreaterThan(0);
    expect(c.brandName).toBe("Acme");
    expect(deriveEndCardContent({}, baseOptions).brandName).toBe("Your brand");
  });

  it("derives an intent-appropriate CTA", () => {
    expect(deriveCta({ purchaseTriggers: "Book an appointment today" })).toBe("Book now");
    expect(deriveCta({ industry: "ecommerce", businessSummary: "Shop our products online" })).toBe("Shop now");
    expect(deriveCta({ businessSummary: "Subscribe to a monthly membership" })).toBe("Subscribe today");
    expect(deriveCta({ businessSummary: "Request a free quote" })).toBe("Get a quote");
    expect(deriveCta({ businessSummary: "A general consultancy" })).toBe("Get started today");
  });

  it("cleans the website and refuses non-URLs", () => {
    expect(deriveWebsite({ websiteUrl: "https://www.example.com/" })).toBe("example.com");
    expect(deriveWebsite({ websiteUrl: "not a site" })).toBe("");
    expect(deriveWebsite({ websiteUrl: "ftp://example.com" })).toBe("");
    expect(deriveWebsite({ websiteUrl: "example.com", brandingWebsite: null }, "https://custom.io/x")).toBe("custom.io/x");
  });

  it("derives the business name, never the raw URL", () => {
    expect(deriveBrandName({ projectName: "ng.quantivarian.com", websiteUrl: "https://ng.quantivarian.com/", businessSummary: "QUANTIVARIAN is a digital learning platform." })).toBe("Quantivarian");
    expect(deriveBrandName({ projectName: "ng.quantivarian.com", websiteUrl: "https://ng.quantivarian.com/" })).toBe("Quantivarian");
    expect(deriveBrandName({ projectName: "Acme Dental", websiteUrl: "https://acme.com" })).toBe("Acme Dental");
    expect(deriveBrandName({ brandingCompanyName: "Acme Dental Ltd", projectName: "acme.com" })).toBe("Acme Dental Ltd");
    expect(deriveBrandName({})).toBe("Your brand");
  });

  it("ends long headlines at a clause boundary with balanced punctuation", () => {
    const c = deriveEndCardContent(
      { projectName: "Quantivarian", uniqueValueProposition: "A comprehensive, intelligent digital learning platform covering the full K-12 spectrum (Pre-Nursery to Senior Secondary) with built-in visual reasoning and exam preparation." },
      baseOptions,
    );
    expect(c.headline.length).toBeLessThanOrEqual(110);
    expect(c.headline.endsWith("(")).toBe(false);
    expect((c.headline.match(/\(/g) ?? []).length).toBe((c.headline.match(/\)/g) ?? []).length);
    expect(c.headline).not.toMatch(/,$/);
  });

  it("reads per-video overrides from the cinematic plan, if any", async () => {
    const { endCardOptionsFromPlan } = await import("../endCardVideo.js");
    expect(endCardOptionsFromPlan(null)).toBeUndefined();
    expect(endCardOptionsFromPlan("not json")).toBeUndefined();
    expect(endCardOptionsFromPlan(JSON.stringify({ endCard: { enabled: false } }))).toEqual({ enabled: false });
    expect(endCardOptionsFromPlan(JSON.stringify({ branding: { endCard: { cta: "Book now" } } }))).toEqual({ cta: "Book now" });
  });

  it("stays enabled by default and normalises a plan-level opt-out", () => {
    expect(normalizeOpts(undefined).enabled).toBe(true);
    const off = normalizeOpts({ enabled: false });
    expect(off.enabled).toBe(false);
    expect(normalizeOpts({ headline: "  Admit  " }).headline).toBe("Admit");
  });

  it("honours customer overrides over derived copy", () => {
    const opts = normalizeEndCardOptions({ headline: "Learn faster", cta: "Start free", website: "quantivarian.com/free" });
    const c = deriveEndCardContent(analysis, opts);
    expect(c.headline).toBe("Learn faster");
    expect(c.cta).toBe("Start free");
    expect(c.website).toBe("quantivarian.com/free");
    expect(c.overridden).toEqual({ headline: true, cta: true, website: true });
  });
});

describe("contrast-safe palette", () => {
  it("keeps text readable on the card background and CTA pill", () => {
    const palettes = [
      derivePalette({ accentColor: "#1f6feb" }),
      derivePalette({ accentColor: "#ffd400", secondaryColor: "#ffffff" }),
      derivePalette({ accentColor: "#000000" }),
      derivePalette({}),
    ];
    for (const p of palettes) {
      expect(contrastRatio(p.text, p.bgAlt)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(p.text, p.bg)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(p.onAccent, p.accent)).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe("layout is overlap-proof and never truncates silently", () => {
  const content = deriveEndCardContent(
    {
      projectName: "Quantivarian",
      websiteUrl: "ng.quantivarian.com",
      uniqueValueProposition: "Interactive exam preparation that adapts to every learner with mock exams and instant feedback",
      purchaseTriggers: "Book a free trial class",
    },
    baseOptions,
  );

  for (const [name, dims] of [
    ["landscape", { width: 1920, height: 1080 }],
    ["square", { width: 1080, height: 1080 }],
    ["vertical", { width: 1080, height: 1920 }],
  ] as const) {
    for (const hasLogo of [true, false]) {
      it(`${name} (${hasLogo ? "logo" : "monogram"}) has no overlapping blocks and stays on screen`, () => {
        const layout = buildEndCardLayout(content, dims, hasLogo);
        expect(layoutHasOverlap(layout.blocks)).toBe(false);
        for (const b of layout.blocks) {
          expect(b.y).toBeGreaterThanOrEqual(0);
          expect(b.y + b.height).toBeLessThanOrEqual(dims.height);
          expect(b.x).toBeGreaterThanOrEqual(0);
          expect(b.x + b.width).toBeLessThanOrEqual(dims.width);
        }
        // Every headline word is rendered (wrap, not cut).
        const rendered = layout.headlineLines.join(" ");
        for (const word of content.headline.replace(/...$/, "").split(" ").slice(0, -1)) {
          expect(rendered).toContain(word);
        }
        expect(layout.headlineLines.length).toBeLessThanOrEqual(3);
      });
    }
  }

  it("shrinks type instead of overflowing when the headline is long", () => {
    const long = deriveEndCardContent(
      { projectName: "Acme", uniqueValueProposition: "A very long value proposition ".repeat(6) },
      normalizeEndCardOptions({ headline: "A very long value proposition ".repeat(6) }),
    );
    const dims = { width: 1080, height: 1080 };
    const layout = buildEndCardLayout(long, dims, true);
    expect(layout.headlineFontSize).toBeLessThan(Math.round(1080 * 0.056));
    expect(layoutHasOverlap(layout.blocks)).toBe(false);
    const last = layout.blocks[layout.blocks.length - 1]!;
    expect(last.y + last.height).toBeLessThanOrEqual(dims.height);
  });

  it("draws a monogram tile when there is no logo, and a logo tile when there is", () => {
    const noLogo = buildEndCardLayout(content, { width: 1080, height: 1080 }, false);
    expect(noLogo.monogramBox).not.toBeNull();
    expect(noLogo.logoBox).toBeNull();
    expect(noLogo.svg).toContain(">Q<");
    const withLogo = buildEndCardLayout(content, { width: 1080, height: 1080 }, true);
    expect(withLogo.logoBox).not.toBeNull();
    expect(withLogo.monogramBox).toBeNull();
  });
});

describe("rasterisation", () => {
  const content = deriveEndCardContent(
    { projectName: "Quantivarian", websiteUrl: "ng.quantivarian.com", uniqueValueProposition: "Learn smarter" },
    normalizeEndCardOptions({ cta: "Start learning" }),
  );

  it("renders a PNG at the exact output dimensions with visible branding", async () => {
    const { png, layout } = await renderEndCardPng(content, { width: 1080, height: 1080 }, null);
    const meta = await sharp(png).metadata();
    expect(meta.width).toBe(1080);
    expect(meta.height).toBe(1080);
    const stats = await sharp(png).stats();
    expect(stats.channels[0]!.stdev).toBeGreaterThan(10); // not a flat blank frame
    expect(layout.svg).toContain("QUANTIVARIAN");
    expect(layout.svg).toContain("Start learning");
    expect(layout.svg).toContain("ng.quantivarian.com");
  });

  it("composites a supplied logo without breaking the card", async () => {
    const logo = await sharp({
      create: { width: 200, height: 200, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } },
    })
      .png()
      .toBuffer();
    const { png } = await renderEndCardPng(content, { width: 1920, height: 1080 }, logo);
    const meta = await sharp(png).metadata();
    expect(meta.width).toBe(1920);
    expect(meta.height).toBe(1080);
    const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
    // The red logo pixel must be present in the composited frame.
    let redPixels = 0;
    for (let i = 0; i < info.width * info.height; i++) {
      const r = data[i * info.channels]!;
      const g = data[i * info.channels + 1]!;
      const b = data[i * info.channels + 2]!;
      if (r > 180 && g < 60 && b < 60) redPixels++;
    }
    expect(redPixels).toBeGreaterThan(1000);
  });
});

describe("merging studio end card choices into the stored plan", () => {
  it("keeps every other blueprint field intact", () => {
    const existing = JSON.stringify({
      visualStyle: "bold",
      shots: [{ shotNumber: 1, duration: 5 }],
      branding: { logoPosition: { x: 0.82, y: 0.82, scale: 0.2 } },
    });
    const merged = JSON.parse(mergeEndCardIntoPlan(existing, { headline: "Apex Roofing", durationSec: 4 })) as Record<string, any>;
    expect(merged.visualStyle).toBe("bold");
    expect(merged.shots).toHaveLength(1);
    expect(merged.branding.logoPosition).toEqual({ x: 0.82, y: 0.82, scale: 0.2 });
    expect(merged.endCard).toEqual({ enabled: true, headline: "Apex Roofing", cta: null, website: null, durationSec: 4, style: "auto", logoScale: 1 });
  });

  it("replaces a previous end card choice rather than stacking it", () => {
    const first = mergeEndCardIntoPlan(null, { cta: "Buy now", durationSec: 5 });
    const second = JSON.parse(mergeEndCardIntoPlan(first, { enabled: false })) as Record<string, any>;
    expect(second.endCard).toEqual({ enabled: false, headline: null, cta: null, website: null, durationSec: 3, style: "auto", logoScale: 1 });
  });

  it("starts clean on a missing or malformed plan and still applies the card", () => {
    const merged = JSON.parse(mergeEndCardIntoPlan("not json", { website: "acme.com" })) as Record<string, any>;
    expect(merged.endCard.website).toBe("acme.com");
    expect(merged.endCard.enabled).toBe(true);
    expect(JSON.parse(mergeEndCardIntoPlan(undefined, {})).endCard.durationSec).toBe(3);
  });
});

describe("end card copy - brand-specific phrasing", () => {
  const growthforge = {
    brandPositioning:
      "Positions itself as the AI Growth Operating System for founders and small teams who need a full marketing department without hiring one.",
    uniqueValueProposition:
      "Paste your URL and get your marketing department: business analysis, competitor research, marketing assets and video campaigns in one AI Growth Operating System.",
    businessSummary:
      "GrowthForge is an AI Growth Operating System that analyzes a business from its website, creates marketing assets and generates video campaigns. Start your free trial today.",
    purchaseTriggers: "Paying an agency more than the marketing budget allows.",
    industry: "AI Marketing SaaS",
  };

  it("lifts the imperative brand line instead of an audience label", () => {
    const { line1, line2 } = deriveHeadlineLines(growthforge as never);
    const full = `${line1} ${line2 ?? ""}`.trim();
    expect(full.toLowerCase()).not.toMatch(/^small teams/i);
    expect(full.toLowerCase()).toMatch(/paste your url|get your marketing department/);
  });

  it("chooses a self-serve trial CTA rather than a quote for a SaaS", () => {
    const intent = detectCtaIntent(growthforge as never);
    const cta = localizedCta(intent, "en");
    expect(intent).not.toBe("quote");
    expect(cta.toLowerCase()).toMatch(/trial|start|get started/);
  });

  it("still picks a quote CTA when the business really asks for quotes", () => {
    const roofer = {
      industry: "Roofing contractor",
      businessSummary: "Free written estimate for every roof replacement.",
      uniqueValueProposition: "Request a free quote for your roof.",
      brandPositioning: "Local roofing experts.",
      purchaseTriggers: "Storm damage or a leaking roof.",
    };
    expect(localizedCta(detectCtaIntent(roofer as never), "en").toLowerCase()).toContain("quote");
  });
});

describe("end card logo presentation", () => {
  const base = {
    projectName: "Quantivarian",
    websiteUrl: "ng.quantivarian.com",
    uniqueValueProposition: "Interactive exam preparation with mock exams",
  };

  it("defaults the end-card logo far larger than the old 72/1000 stamp", () => {
    const content = deriveEndCardContent(base, normalizeEndCardOptions({}));
    const design = designEndCard(content, { width: 1920, height: 1080 }, true, { aspectRatio: "16:9", seed: "s" });
    // unit = 1.08 for 1920x1080 -> 118 * 1.08 = 127px tall logo box.
    expect(design.blocks.logo!.h).toBeGreaterThanOrEqual(120);
  });

  it("scales the logo independently of everything else", () => {
    const content = deriveEndCardContent(base, normalizeEndCardOptions({}));
    const small = designEndCard(content, { width: 1920, height: 1080 }, true, { aspectRatio: "16:9", seed: "s", logoScale: 1 });
    const big = designEndCard(content, { width: 1920, height: 1080 }, true, { aspectRatio: "16:9", seed: "s", logoScale: 2 });
    expect(big.blocks.logo!.h).toBeGreaterThan(small.blocks.logo!.h * 1.8);
    // The stack still fits: type may tighten slightly to make room, but it never
    // collapses below the readable floor and nothing leaves the frame.
    expect(big.blocks.headline[0]!.fontSize).toBeGreaterThanOrEqual(Math.round(small.blocks.headline[0]!.fontSize * 0.85));
    // The stack still fits at double size: no overlaps, nothing pushed off frame.
    const layout = buildEndCardLayout(content, { width: 1920, height: 1080 }, true, { aspectRatio: "16:9", seed: "s", logoScale: 2 });
    expect(layoutHasOverlap(layout.blocks)).toBe(false);
    for (const b of layout.blocks) {
      expect(b.y).toBeGreaterThanOrEqual(0);
      expect(b.y + b.height).toBeLessThanOrEqual(1080);
    }
  });

  it("settles the whole message inside the first second of the card", () => {
    // The card's opening ~0.6s is a crossfade from the last scene, so a
    // proportional reveal left the CTA and URL unreadable before the video
    // ended. Readable elements are timed in seconds now.
    for (const dur of [2, 3, 5]) {
      const [, webEnd] = __dc.__testing.motionWindow("website", dur);
      expect(webEnd * dur).toBeLessThanOrEqual(1.0); // seconds, not a fraction
      expect(webEnd).toBeLessThan(0.5); // settled before the half-way point
    }
    // The sweep stays proportional: it always closes the card.
    for (const dur of [2, 3, 5]) {
      expect(__dc.__testing.motionWindow("sweep", dur)).toEqual([0.55, 0.98]);
    }
  });

  it("clamps the slider to a sane range", () => {
    expect(normalizeEndCardOptions({ logoScale: 99 }).logoScale).toBe(2.5);
    expect(normalizeEndCardOptions({ logoScale: 0.01 }).logoScale).toBe(0.5);
    expect(normalizeEndCardOptions({ logoScale: "nonsense" }).logoScale).toBe(1);
  });
});

describe("end card logo compositing", () => {
  /** A fully-typed card content fixture - no casts, so drift breaks the build. */
  const content = (): Parameters<typeof designEndCard>[0] => ({
    brandName: "Quantivarian",
    headline: "From First Steps to Exam Success",
    headlineLines: { line1: "From First Steps", line2: "to Exam Success" },
    cta: "Start learning today",
    website: "ng.quantivarian.com",
    phone: null,
    logoSignedUrl: "logo:present",
    palette: {
      bg: "#0b1220",
      bgAlt: "#111a2e",
      accent: "#00D4FF",
      onAccent: "#04121c",
      text: "#ffffff",
      muted: "#9fb3c8",
    },
    language: "en",
    sector: "education" as Parameters<typeof designEndCard>[0]["sector"],
    overridden: { headline: true, cta: true, website: true },
  });

  /** The designed card the studio would render for this content. */
  const makeDesign = () =>
    designEndCard(content(), { width: 1920, height: 1080 }, true, { aspectRatio: "16:9", seed: "s" });

  /** A transparent PNG: solid white block in the middle, wide empty margin. */
  async function transparentLogo(w = 300, h = 300): Promise<Buffer> {
    const raw = Buffer.alloc(w * h * 4, 0);
    for (let y = h * 0.25; y < h * 0.75; y += 1) {
      for (let x = w * 0.25; x < w * 0.75; x += 1) {
        const i = (Math.floor(y) * w + Math.floor(x)) * 4;
        raw[i] = 255; raw[i + 1] = 255; raw[i + 2] = 255; raw[i + 3] = 255;
      }
    }
    return sharp(raw, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
  }

  it("paints nothing but the logo's own pixels - no halo, glow or backdrop", async () => {
    const design = makeDesign();
    const layer = await prepareEndCardLogo(design, await transparentLogo());
    expect(layer).not.toBeNull();

    // Settled frame, with and without the customer's logo.
    const withLogo = await sharp(await renderDesignFrame(design, 1, { logoLayer: layer, animate: false, durationSec: 3 }))
      .raw().toBuffer({ resolveWithObject: true });
    const without = await sharp(await renderDesignFrame(design, 1, { logoLayer: null, animate: false, durationSec: 3 }))
      .raw().toBuffer({ resolveWithObject: true });

    const { width: W, height: H, channels } = withLogo.info;
    const a = withLogo.data;
    const b = without.data;

    // Where does the composite actually change the frame?
    let minX = W, maxX = -1, minY = H, maxY = -1;
    let changed = 0;
    for (let y = 0; y < H; y += 1) {
      for (let x = 0; x < W; x += 1) {
        const i = (y * W + x) * channels;
        if (Math.abs(a[i]! - b[i]!) > 6 || Math.abs(a[i + 1]! - b[i + 1]!) > 6 || Math.abs(a[i + 2]! - b[i + 2]!) > 6) {
          changed += 1;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    expect(changed).toBeGreaterThan(1000);

    // The changed footprint must be no larger than the opaque part of the logo
    // (the transparent border is 25% of each side), so nothing is painted into
    // the surrounding background: no glow, no shadow, no plate.
    const box = design.blocks.logo!;
    expect(maxX - minX).toBeLessThanOrEqual(Math.ceil(layer!.width * 0.56));
    expect(maxY - minY).toBeLessThanOrEqual(Math.ceil(layer!.height * 0.56));

    // ...and it must sit inside the logo box the layout reserved for it.
    expect(minX).toBeGreaterThanOrEqual(Math.floor(box.x) - 2);
    expect(maxX).toBeLessThanOrEqual(Math.ceil(box.x + box.w) + 2);
    expect(minY).toBeGreaterThanOrEqual(Math.floor(box.y) - 2);
    expect(maxY).toBeLessThanOrEqual(Math.ceil(box.y + box.h) + 2);
  });

  it("keeps the logo's proportions and gives it a generous default size", async () => {
    const design = makeDesign();
    const box = design.blocks.logo!;
    // Default size on a 1920x1080 card: the logo owns a real slice of the frame.
    expect(box.h).toBeGreaterThanOrEqual(1080 * 0.1);
    // A 2:1 logo must stay 2:1, never squashed into the box.
    const wide = await transparentLogo(400, 200);
    const layer = await prepareEndCardLogo(design, wide);
    expect(layer).not.toBeNull();
    const ratio = layer!.width / layer!.height;
    expect(ratio).toBeGreaterThan(1.9);
    expect(ratio).toBeLessThan(2.1);
    // ...and it fits inside the reserved box.
    expect(layer!.width).toBeLessThanOrEqual(Math.ceil(box.w) + 2);
    expect(layer!.height).toBeLessThanOrEqual(Math.ceil(box.h) + 2);
  });
});
