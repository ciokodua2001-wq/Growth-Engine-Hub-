import sharp from "sharp";
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  chooseQuietRegion,
  composeStudioCreative,
  deriveAutomaticStudioText,
  deriveStudioBusinessName,
  estimateTextWidth,
  extractStudioCommercialText,
  planStudioOverlay,
  renderStudioOverlaySvg,
  StudioCompositionError,
  validateStudioLayout,
} from "../studioOverlay.js";
import { buildStudioPrompt, studioCanvasFor } from "../studioImagePrompt.js";
import type { GroundingContext } from "../projectContext.js";

function ctx(overrides: Partial<{ name: string; websiteUrl: string | null; logoUrl: string | null }> = {}): GroundingContext {
  return {
    project: {
      id: 1,
      name: overrides.name ?? "Quantivarian",
      websiteUrl: overrides.websiteUrl === undefined ? "https://ng.quantivarian.com" : overrides.websiteUrl,
      logoUrl: overrides.logoUrl ?? null,
      description: "Educational technology platform",
    },
    analysis: {
      industry: "EdTech",
      products: "Interactive science lessons",
      services: null,
      uniqueValueProposition: "Visual science lessons for Nigerian secondary school students",
      targetCustomers: "Nigerian secondary school students and their parents",
      targetMarkets: "Nigeria",
      operatingLocations: "Lagos, Nigeria",
      brandVoice: "Encouraging, bright, trustworthy",
      brandPositioning: null,
      customerBenefits: null,
      businessSummary: "EdTech platform",
    },
    personas: [],
    strategy: null,
    competitors: [],
  } as unknown as GroundingContext;
}

const QUANTIVARIAN_PROMPT =
  "A high-end, cinematic promotional photograph for an educational technology platform. " +
  "In a bright, modern home study space bathed in warm golden-hour sunlight, an enthusiastic Nigerian " +
  "secondary school student and a supportive parent smile together while looking at a sleek laptop. " +
  "Integrated cleanly into the negative space on the right side of the frame is bold, modern sans-serif " +
  "graphic design typography: a clean badge at the top reading 'QUANTIVARIAN', followed by a prominent, " +
  "vibrant call-to-action button that says 'SIGN UP FOR FREE TODAY', and a crisp, clearly legible URL bar " +
  "directly beneath it reading 'ng.quantivarian.com'. High contrast, balanced layout, professional digital ad banner style.";

const NO_TEXT_PHOTO_PROMPT =
  "A barista pouring latte art in a sunlit neighbourhood cafe, shallow depth of field, 35mm film look.";

async function solidBackground(width: number, height: number): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: { r: 205, g: 120, b: 60 } } })
    .jpeg()
    .toBuffer();
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Layer A - dedicated Creative Image Studio prompt", () => {
  it("preserves explicit customer instructions and never injects the social no-text template", () => {
    const prompt = buildStudioPrompt({ userPrompt: QUANTIVARIAN_PROMPT, style: "photorealistic", orientation: "landscape", ctx: ctx() });
    expect(prompt).toContain("QUANTIVARIAN");
    expect(prompt).toContain("SIGN UP FOR FREE TODAY");
    expect(prompt).toContain("ng.quantivarian.com");
    expect(prompt).toContain("Creative Image Studio".split(" ")[0]); // brief header present
    expect(prompt).not.toMatch(/No text, lettering, typography/i);
    expect(prompt).not.toContain("social feed");
    expect(prompt).not.toMatch(/\.\. Brand/); // punctuation artifact fixed
  });

  it("grounds prompts in authoritative project intelligence including website, products, market, personas and strategy", () => {
    const c = ctx();
    (c.personas as unknown as Array<Record<string, unknown>>).push({ name: "Tolu", occupation: "Parent" });
    (c as unknown as { strategy: Record<string, unknown> }).strategy = {
      positioningStatement: "Nigeria's most engaging science revision tool",
      messagingFramework: "Bright, visual, exam-ready",
    };
    const prompt = buildStudioPrompt({ userPrompt: "Create a brand awareness graphic", style: "minimal", orientation: "square", ctx: c });
    expect(prompt).toContain("https://ng.quantivarian.com");
    expect(prompt).toContain("Interactive science lessons");
    expect(prompt).toContain("Nigeria");
    expect(prompt).toContain("Tolu");
    expect(prompt).toContain("Nigeria's most engaging science revision tool");
    expect(prompt).toContain("highest priority");
  });

  it("reserves clean space and forbids model-rendered text when the deterministic overlay will compose it", () => {
    const prompt = buildStudioPrompt({
      userPrompt: QUANTIVARIAN_PROMPT, style: "photorealistic", orientation: "landscape", ctx: ctx(), reservedRegion: "right",
    });
    expect(prompt).toContain("right-hand side");
    expect(prompt).toMatch(/Do NOT render any text/);
    const portrait = buildStudioPrompt({
      userPrompt: QUANTIVARIAN_PROMPT, style: "photorealistic", orientation: "portrait", ctx: ctx(), reservedRegion: "bottom",
    });
    expect(portrait).toContain("bottom band");
  });

  it("leaves standalone photography prompts free of any no-text ban", () => {
    const prompt = buildStudioPrompt({ userPrompt: NO_TEXT_PHOTO_PROMPT, style: "photorealistic", orientation: "landscape", ctx: ctx(), reservedRegion: null });
    expect(prompt).toContain(NO_TEXT_PHOTO_PROMPT);
    expect(prompt).not.toMatch(/Do NOT render any text/);
  });
});

describe("Text extraction - exact commercial strings", () => {
  it("extracts exact brand, CTA and website from the acceptance prompt", () => {
    const spec = extractStudioCommercialText(QUANTIVARIAN_PROMPT, ctx());
    expect(spec.needsOverlay).toBe(true);
    expect(spec.businessName).toBe("QUANTIVARIAN");
    expect(spec.cta).toBe("SIGN UP FOR FREE TODAY");
    expect(spec.website).toBe("ng.quantivarian.com"); // country subdomain preserved exactly
    expect(spec.requiredTexts).toEqual(["QUANTIVARIAN", "SIGN UP FOR FREE TODAY", "ng.quantivarian.com"]);
  });

  it("does not force an overlay for standalone photography", () => {
    const spec = extractStudioCommercialText(NO_TEXT_PHOTO_PROMPT, ctx());
    expect(spec.needsOverlay).toBe(false);
    expect(spec.requiredTexts).toEqual([]);
  });

  it("falls back to authoritative project name and website when branding/url is requested without wording", () => {
    const spec = extractStudioCommercialText("A warm banner with the brand logo and a website URL on the right", ctx({ name: "Zuri Dental" }));
    expect(spec.businessName).toBe("Zuri Dental");
    expect(spec.website).toBe("https://ng.quantivarian.com");
    expect(spec.logoRequested).toBe(true);
  });

  it("uses neutral CTA wording without inventing offers when only a CTA is requested", () => {
    const spec = extractStudioCommercialText("Promotional banner with a strong call-to-action button, no price claims", ctx({ name: "Zuri Dental" }));
    expect(spec.cta).toBe("Learn More");
    const all = JSON.stringify(spec);
    expect(all).not.toMatch(/discount|% off|free|guarantee|money.back/i);
  });

  it("deduplicates repeated critical strings and honours explicit overrides", () => {
    const spec = extractStudioCommercialText("Poster with 'SHOP NOW' headline and 'SHOP NOW' button", ctx(), { website: "shop.example.co.ke/" });
    expect(spec.website).toBe("shop.example.co.ke/");
    expect(spec.requiredTexts.filter((t) => t.toLowerCase() === "shop now")).toHaveLength(1);
  });

  it("keeps explicit customer strings over project defaults (no hardcoded brand)", () => {
    const spec = extractStudioCommercialText(
      "Banner for 'Mombasa Fresh Fish' with button 'ORDER TODAY' and URL 'mombasafish.co.ke'",
      ctx({ name: "Quantivarian" }),
    );
    expect(spec.businessName).toBe("Mombasa Fresh Fish");
    expect(spec.cta).toBe("ORDER TODAY");
    expect(spec.website).toBe("mombasafish.co.ke");
  });
});

describe("Deterministic layout, wrapping and validation", () => {
  it("wraps long business names and URLs while staying inside the canvas", () => {
    const spec = extractStudioCommercialText(
      "Branded ad with 'The International Association of Independent Renewable Energy Consultants' and 'https://subdomain.very-long-company-domain.example.co.uk/offers/spring?ref=poster' and button 'GET A FREE QUOTE NOW'",
      ctx(),
    );
    const layout = planStudioOverlay(spec, { width: 1152, height: 648 }, false);
    for (const box of layout.boxes) {
      expect(box.x).toBeGreaterThanOrEqual(layout.inner.x);
      expect(box.x + box.width).toBeLessThanOrEqual(layout.inner.x + layout.inner.width + 0.51);
      expect(box.y + box.height).toBeLessThanOrEqual(layout.inner.y + layout.inner.height + 0.51);
      expect(box.lines.join(" ").replace(/\s+/g, "")).toBe(box.text.replace(/\s+/g, ""));
      expect(box.fontSize).toBeGreaterThanOrEqual(12);
    }
    const urlBox = layout.boxes.find((b) => b.kind === "website")!;
    expect(urlBox.lines.length).toBeGreaterThan(1);
  });

  it("supports special characters and international text without alteration", () => {
    const spec = extractStudioCommercialText("Banner with 'Café Élégance & Co <Ltd>' and 'https://cafe.example.fr'", ctx());
    expect(spec.businessName).toBe("Café Élégance & Co <Ltd>");
    const layout = planStudioOverlay(spec, { width: 1024, height: 1024 }, false);
    const svg = renderStudioOverlaySvg(layout);
    const brandBox = layout.boxes.find((b) => b.kind === "businessName")!;
    expect(brandBox.lines.join(" ")).toBe("Café Élégance & Co <Ltd>");
    expect(svg).toContain("Café Élégance &amp; Co");
    expect(svg).toContain("&lt;Ltd&gt;");
    expect(svg).toContain("https://cafe.example.fr");
    const cjk = extractStudioCommercialText("海报标题 '科学课程' 和 'https://example.cn'", ctx());
    expect(cjk.needsOverlay).toBe(true);
    expect(cjk.requiredTexts).toContain("科学课程");
    expect(cjk.website).toBe("https://example.cn");
    const cjkLayout = planStudioOverlay(cjk, { width: 1024, height: 1024 }, false);
    expect(cjkLayout.boxes.some((b) => b.text === "科学课程")).toBe(true);
  });

  it("adapts layout region and surface to orientation and design profile", () => {
    const spec = extractStudioCommercialText(QUANTIVARIAN_PROMPT, ctx());
    const land = planStudioOverlay(spec, { width: 1152, height: 648 }, false);
    expect(land.panel.region).toBe("right");
    expect(land.panel.x).toBeGreaterThanOrEqual(0);
    expect(land.panel.x + land.panel.width).toBeLessThanOrEqual(1152);
    const port = planStudioOverlay(spec, { width: 648, height: 1152 }, false);
    expect(port.panel.region).toBe("bottom");
    expect(port.panel.y).toBeGreaterThanOrEqual(0);
    expect(port.panel.y + port.panel.height).toBeLessThanOrEqual(1152);
  });

  it("rejects overlapping boxes and out-of-bounds text deterministically", () => {
    const spec = extractStudioCommercialText(QUANTIVARIAN_PROMPT, ctx());
    const layout = planStudioOverlay(spec, { width: 1152, height: 648 }, false);
    const tampered = { ...layout, boxes: layout.boxes.map((b, i) => (i === 1 ? { ...b, y: layout.boxes[0].y } : b)) };
    expect(() => validateStudioLayout(tampered, spec)).toThrow(StudioCompositionError);
    const clipped = { ...layout, boxes: layout.boxes.map((b, i) => (i === 0 ? { ...b, width: layout.inner.width + 500 } : b)) };
    expect(() => validateStudioLayout(clipped, spec)).toThrow(StudioCompositionError);
  });

  it("rejects text that cannot fit legibly", () => {
    const spec = extractStudioCommercialText("Banner with a single word", ctx());
    spec.businessName = "Z".repeat(400);
    spec.requiredTexts = [spec.businessName];
    expect(() => planStudioOverlay(spec, { width: 648, height: 1152 }, false)).toThrow(StudioCompositionError);
  });
});

describe("Layer B - deterministic raster composition", () => {
  it("composes the exact requested text into the final JPEG using the adaptive profile surface and CTA colours", async () => {
    const businessCtx = ctx();
    (businessCtx.analysis as unknown as Record<string, unknown>).industry = "Educational Technology";
    const spec = extractStudioCommercialText(QUANTIVARIAN_PROMPT, businessCtx);
    const background = await solidBackground(1152, 648);
    const result = await composeStudioCreative({
      background, spec, expected: { width: 1152, height: 648 },
      ctx: businessCtx, prompt: QUANTIVARIAN_PROMPT, style: "photorealistic",
    });

    expect(result.mimeType).toBe("image/jpeg");
    expect(result.width).toBe(1152);
    expect(result.height).toBe(648);
    expect(result.layout.design.id).toBe("edtech"); // education → light card, amber CTA, not a dark panel
    expect(result.layout.design.surface).toBe("editorial");
    expect(result.layout.boxes.map((b) => b.text)).toEqual(
      expect.arrayContaining(["QUANTIVARIAN", "SIGN UP FOR FREE TODAY", "ng.quantivarian.com"]),
    );

    // Composed surface must visibly replace the background inside the card (proves raster compositing).
    const panelSample = await sharp(result.buffer)
      .extract({ left: Math.round(result.layout.panel.x + result.layout.panel.width / 2 - 4), top: Math.round(result.layout.panel.y + result.layout.panel.height - 20), width: 8, height: 8 })
      .raw()
      .toBuffer();
    const bgR = Math.abs(panelSample[0] - 205) + Math.abs(panelSample[1] - 120) + Math.abs(panelSample[2] - 60);
    expect(bgR).toBeGreaterThan(120);

    // CTA fill uses the profile accent colour (amber for edtech) in the final raster.
    const hex = result.layout.design.accentHex.replace("#", "");
    const accent = [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
    const cta = result.layout.boxes.find((b) => b.kind === "cta")!;
    const ctaPixels = await sharp(result.buffer)
      .extract({ left: Math.round(cta.x), top: Math.round(cta.y), width: Math.round(cta.width), height: Math.round(cta.height) })
      .raw()
      .toBuffer({ resolveWithObject: true });
    let accentPx = 0;
    let dark = 0;
    for (let i = 0; i + 2 < ctaPixels.data.length; i += ctaPixels.info.channels) {
      const r = ctaPixels.data[i], g = ctaPixels.data[i + 1], b = ctaPixels.data[i + 2];
      if (Math.abs(r - accent[0]) + Math.abs(g - accent[1]) + Math.abs(b - accent[2]) < 90) accentPx++;
      if (r < 70 && g < 70 && b < 70) dark++;
    }
    expect(accentPx).toBeGreaterThan(200);
    expect(dark).toBeGreaterThan(20);
  });

  it("produces a final raster for portrait and square canvases with correct dimensions", async () => {
    const spec = extractStudioCommercialText("Badge with 'NAIROBI DENTAL' and website 'nairobidental.co.ke'", ctx({ name: "Nairobi Dental" }));
    for (const [w, h] of [[648, 1152], [1024, 1024]] as const) {
      const background = await solidBackground(w, h);
      const out = await composeStudioCreative({ background, spec, expected: { width: w, height: h } });
      expect(out.width).toBe(w);
      expect(out.height).toBe(h);
    }
  });

  it("renders logo deterministically when requested and available", async () => {
    const logoPng = await sharp({ create: { width: 120, height: 60, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } } })
      .png()
      .toBuffer();
    const fetchMock = vi.fn(async () => new Response(logoPng, { status: 200, headers: { "content-type": "image/png" } }));
    vi.stubGlobal("fetch", fetchMock);
    const spec = extractStudioCommercialText("Ad with brand logo and 'ACME LABS'", ctx({ name: "Acme Labs", logoUrl: "https://cdn.example.test/logo.png" }));
    const background = await solidBackground(1152, 648);
    const out = await composeStudioCreative({ background, spec });
    expect(out.layout.boxes.some((b) => b.kind === "logo")).toBe(true);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("fails transparently when a requested logo cannot be fetched", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 404, headers: { "content-type": "text/plain" } })));
    const spec = extractStudioCommercialText("Ad with brand logo", ctx({ name: "Acme Labs", logoUrl: "https://cdn.example.test/missing.png" }));
    const background = await solidBackground(1152, 648);
    await expect(composeStudioCreative({ background, spec })).rejects.toMatchObject({ name: "StudioCompositionError", code: "logo_unavailable" });
  });

  it("refuses composition when no overlay was requested (photography untouched)", async () => {
    const spec = extractStudioCommercialText(NO_TEXT_PHOTO_PROMPT, ctx());
    const background = await solidBackground(1152, 648);
    await expect(composeStudioCreative({ background, spec })).rejects.toMatchObject({ code: "not_requested" });
  });

  it("rejects a background whose dimensions do not match the expected canvas", async () => {
    const spec = extractStudioCommercialText(QUANTIVARIAN_PROMPT, ctx());
    const background = await solidBackground(1024, 1024);
    await expect(composeStudioCreative({ background, spec, expected: { width: 1152, height: 648 } })).rejects.toMatchObject({
      code: "background_dimensions",
    });
  });

  it("estimates widths conservatively (uppercase wider than lowercase)", () => {
    expect(estimateTextWidth("WWWW", 40)).toBeGreaterThan(estimateTextWidth("iiii", 40) * 2);
  });
});

describe("Automatic branded composition for a blank brief", () => {
  /** Mirrors project 213 (ng.quantivarian.com) as stored in the DEV database. */
  function quantivarian213(): GroundingContext {
    return {
      project: {
        id: 213,
        name: "ng.quantivarian.com",
        websiteUrl: "https://ng.quantivarian.com/",
        logoUrl: null,
        description: null,
      },
      analysis: {
        industry: "Educational technology (EdTech) and K-12 e-learning.",
        products:
          "Tiered digital access packages containing interactive lesson modules, practice quizzes, exam preparation courses and parental progress reporting.",
        services: "Curriculum-relevant content delivery synchronized with the Nigerian NERDC framework.",
        uniqueValueProposition:
          "It merges a globally branded digital interface with hyper-localized, curriculum-compliant study materials, uniquely integrating multi-modal learning formats and built-in parental oversight.",
        targetCustomers:
          "Nigerian students enrolled in Pre-Nursery through Senior Secondary programs and their parents or guardians who manage academic scheduling.",
        targetMarkets: "Nigeria",
        operatingLocations: "Nigeria",
        brandVoice: "Trustworthy, encouraging",
        brandPositioning: "Positioned as a premium, next-generation EdTech solution that standardizes academic excellence.",
        customerBenefits:
          "Students gain predictable access to synchronized, interactive study materials and targeted exam drills, while parents receive automated progress reporting.",
        businessSummary:
          "QUANTIVARIAN delivers a digital learning ecosystem for students from Pre-Nursery to Senior Secondary, providing interactive lessons, study notes, quizzes, and examination preparation tools.",
      },
      personas: [],
      strategy: null,
      competitors: [],
    } as unknown as GroundingContext;
  }

  it("blank prompt produces a branded creative instead of the raw background", () => {
    const spec = extractStudioCommercialText("", quantivarian213());
    expect(spec.needsOverlay).toBe(true);
    expect(spec.businessName).toBe("QUANTIVARIAN"); // exact casing from project intelligence
    expect(spec.headline).toContain("delivers a digital learning ecosystem");
    expect(spec.extraLines.length).toBe(1);
    expect(spec.cta).toBe("Learn More");
    expect(spec.website).toBe("ng.quantivarian.com");
    expect(spec.requiredTexts).toEqual([spec.businessName, spec.headline, ...spec.extraLines, spec.cta, spec.website]);
  });

  it("whitespace-only prompts behave like a blank brief", () => {
    const spec = extractStudioCommercialText("   \n  ", quantivarian213());
    expect(spec.needsOverlay).toBe(true);
    expect(spec.businessName).toBe("QUANTIVARIAN");
  });

  it("derives the brand token from a domain-named project when analysis is unavailable", () => {
    expect(deriveStudioBusinessName({ project: { name: "ng.quantivarian.com" } })).toBe("Quantivarian");
    expect(deriveStudioBusinessName({ project: { name: "Zuri Dental" } })).toBe("Zuri Dental");
    expect(deriveStudioBusinessName(null)).toBeUndefined();
  });

  it("uses the project's output language for automatically generated CTA and copy", () => {
    const snapshot = quantivarian213();
    (snapshot.analysis as { businessSummary: string }).businessSummary =
      "QUANTIVARIAN ofrece un ecosistema digital de aprendizaje para estudiantes de primaria y secundaria.";
    (snapshot.analysis as { customerBenefits: string }).customerBenefits =
      "Los estudiantes acceden a materiales interactivos y los padres reciben informes de progreso.";
    const spec = extractStudioCommercialText("", snapshot, {}, { defaultCta: "Conoce Más" });
    expect(spec.cta).toBe("Conoce Más");
    expect(spec.headline).toContain("ecosistema digital de aprendizaje");
    expect(spec.extraLines[0]).toContain("Los estudiantes acceden");
    expect(JSON.stringify(spec)).not.toMatch(/Learn More/);
  });

  it("never invents offers, discounts, guarantees or statistics", () => {
    const spec = extractStudioCommercialText("", quantivarian213());
    expect(JSON.stringify(spec)).not.toMatch(/discount|% off|free trial|guarantee|money.back|#1|best in/i);
  });

  it("keeps explicit photography-only and no-text requests free of overlays", () => {
    const photoOnly = extractStudioCommercialText(
      "A bright classroom with students working at desks, photography only.",
      quantivarian213(),
    );
    expect(photoOnly.needsOverlay).toBe(false);
    expect(photoOnly.requiredTexts).toEqual([]);
    const noText = extractStudioCommercialText("Sunlit classroom, no text and no logo", quantivarian213());
    expect(noText.needsOverlay).toBe(false);
    const senzaTesto = extractStudioCommercialText("Aula luminosa, sin texto", quantivarian213());
    expect(senzaTesto.needsOverlay).toBe(false);
  });

  it("still honours a descriptive brief that asks for no wording", () => {
    const spec = extractStudioCommercialText("Close-up of a ceramic coffee cup, no logo", quantivarian213());
    expect(spec.logoRequested).toBe(false);
    expect(spec.needsOverlay).toBe(false);
  });

  it("preserves exact customer-entered text when supplied alongside a blank brief", () => {
    const spec = extractStudioCommercialText("", quantivarian213(), {
      businessName: "Quantivarian NG",
      headline: "LEARN WITHOUT LIMITS",
      cta: "START TODAY",
    });
    expect(spec.businessName).toBe("Quantivarian NG");
    expect(spec.headline).toBe("LEARN WITHOUT LIMITS");
    expect(spec.cta).toBe("START TODAY");
    expect(spec.extraLines).toEqual([]); // no derived copy beside an explicit headline
    expect(spec.website).toBe("ng.quantivarian.com");
  });

  it("includes the available logo automatically and skips it when absent", () => {
    const withLogo = quantivarian213();
    (withLogo.project as { logoUrl: string | null }).logoUrl = "https://cdn.test/logo.png";
    const spec = extractStudioCommercialText("", withLogo);
    expect(spec.logoRequested).toBe(true);
    expect(spec.logoUrl).toBe("https://cdn.test/logo.png");
    expect(extractStudioCommercialText("", quantivarian213()).logoRequested).toBe(false);
  });

  it("fits a provider background of a different canvas onto the requested canvas when normalizing", async () => {
    const spec = deriveAutomaticStudioText(quantivarian213());
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([1]), { status: 404 })));
    // Gemini returns its own approximate canvas (e.g. 1376x768 for a 1536x1024 request).
    const background = await solidBackground(1376, 768);
    const strict = await composeStudioCreative({
      background,
      spec,
      expected: { width: 1536, height: 1024 },
      ctx: quantivarian213(),
      prompt: "",
      style: "photorealistic",
      language: "en",
    }).catch((err) => err);
    expect(strict).toBeInstanceOf(StudioCompositionError);
    expect((strict as StudioCompositionError).code).toBe("background_dimensions");

    const out = await composeStudioCreative({
      background,
      spec,
      expected: { width: 1536, height: 1024 },
      normalizeBackground: true,
      ctx: quantivarian213(),
      prompt: "",
      style: "photorealistic",
      language: "en",
    });
    expect(out.width).toBe(1536);
    expect(out.height).toBe(1024);
    expect(out.mimeType).toBe("image/jpeg");
    expect(out.layout.boxes.map((b) => b.text)).toContain(spec.headline);
  });

  it("composes the automatic creative into a real JPEG for every orientation and plan canvas", async () => {
    const spec = deriveAutomaticStudioText(quantivarian213());
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([1]), { status: 404 })));
    for (const plan of ["trial", "paid"] as const) {
      for (const orientation of ["landscape", "portrait", "square"] as const) {
        const canvas = studioCanvasFor(orientation, plan);
        const background = await solidBackground(canvas.width, canvas.height);
        const out = await composeStudioCreative({
          background,
          spec,
          expected: { width: canvas.width, height: canvas.height },
          ctx: quantivarian213(),
          prompt: "",
          style: "photorealistic",
          language: "en",
        });
        expect(out.mimeType).toBe("image/jpeg");
        expect(out.width).toBe(canvas.width);
        expect(out.height).toBe(canvas.height);
        const rendered = out.layout.boxes.map((b) => b.text);
        expect(rendered).toContain(spec.businessName);
        expect(rendered).toContain(spec.headline);
        expect(rendered).toContain(spec.cta);
        expect(rendered).toContain(spec.website);
      }
    }
  });
});

describe("chooseQuietRegion (subject-aware text placement)", () => {
  it("prefers a clearly calmer region over the orientation default", async () => {
    const w = 320;
    const h = 320;
    const raw = Buffer.alloc(w * h * 3);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 3;
        if (x >= Math.floor(w * 0.6)) {
          raw[i] = 128; raw[i + 1] = 128; raw[i + 2] = 128;
        } else {
          const v = (x * 37 + y * 53) % 255;
          raw[i] = v; raw[i + 1] = v; raw[i + 2] = v;
        }
      }
    }
    const img = await sharp(raw, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
    expect(await chooseQuietRegion(img, "bottom")).toBe("right");
    expect(await chooseQuietRegion(img, "right")).toBe("right");
  });

  it("keeps the default region when both regions are equally calm", async () => {
    const img = await sharp({
      create: { width: 200, height: 200, channels: 3, background: { r: 120, g: 130, b: 140 } },
    }).png().toBuffer();
    expect(await chooseQuietRegion(img, "bottom")).toBe("bottom");
    expect(await chooseQuietRegion(img, "right")).toBe("right");
  });

  it("falls back to the default on undecodable input", async () => {
    expect(await chooseQuietRegion(Buffer.from("not an image"), "bottom")).toBe("bottom");
  });

  it("plans the overlay in the chosen region", () => {
    const spec = extractStudioCommercialText("Poster for Quantivarian with 'Quantivarian' and 'https://quantivarian.com'", ctx());
    const layout = planStudioOverlay(spec, { width: 1024, height: 1024 }, false, undefined, "right");
    expect(layout.panel.region).toBe("right");
    const bottom = planStudioOverlay(spec, { width: 1024, height: 1024 }, false, undefined, "bottom");
    expect(bottom.panel.region).toBe("bottom");
  });
});
