/**
 * Branded end card design engine.
 *
 * An end card is the last thing a viewer sees, so it is treated as a designed
 * frame rather than a title slide: a visual direction is chosen from the
 * business (industry, brand colours, footage style), the copy is typeset in two
 * tones, and the whole frame is animated by generating a vector scene per
 * frame. No AI video generation is involved - it is SVG + rasterisation, which
 * is fast, deterministic and free.
 *
 * Directions: cinematic · futuristic · luxury · minimalist · editorial · vibrant
 */
import sharp from "sharp";
import type { EndCardContent } from "./endCard.js";
import type { Sector } from "./endCardCopy.js";
import { isRtlLanguage, languageBase } from "./endCardCopy.js";
import {
  ensureContrast,
  contrastRatio,
  darken,
  lighten,
  mix,
  normaliseHex,
  parseHex,
  pickTextColor,
  relativeLuminance,
  toHex,
  withAlpha,
} from "./endCardColor.js";

// ── Public vocabulary ────────────────────────────────────────────────────────

export type EndCardStyleId = "cinematic" | "futuristic" | "luxury" | "minimalist" | "editorial" | "vibrant";
export type EndCardStyleChoice = "auto" | EndCardStyleId;

export const END_CARD_STYLES: ReadonlyArray<{ id: EndCardStyleChoice; label: string; blurb: string }> = [
  { id: "auto", label: "Smart Auto", blurb: "Chooses the direction from your industry, brand colours and footage style" },
  { id: "cinematic", label: "Cinematic", blurb: "Deep tones and sweeping light ribbons" },
  { id: "futuristic", label: "Futuristic", blurb: "Data grids and luminous curves" },
  { id: "luxury", label: "Luxury", blurb: "Serif restraint, fine gold rules" },
  { id: "minimalist", label: "Minimalist", blurb: "Quiet light canvas, hairline type" },
  { id: "editorial", label: "Editorial", blurb: "Warm paper, italic accents" },
  { id: "vibrant", label: "Vibrant", blurb: "Bold gradients and energetic geometry" },
];

const STYLE_IDS: EndCardStyleId[] = ["cinematic", "futuristic", "luxury", "minimalist", "editorial", "vibrant"];

export function normalizeStyleChoice(value: unknown): EndCardStyleChoice {
  if (typeof value !== "string") return "auto";
  const v = value.trim().toLowerCase();
  if (v === "auto" || v === "") return "auto";
  return (STYLE_IDS as string[]).includes(v) ? (v as EndCardStyleId) : "auto";
}

// ── Font stacks ──────────────────────────────────────────────────────────────

const FONTS = {
  sansDisplay: "'URW Gothic','Nimbus Sans','Liberation Sans','DejaVu Sans','Noto Sans',sans-serif",
  sansBody: "'Nimbus Sans','Liberation Sans','DejaVu Sans','Noto Sans',sans-serif",
  serifDisplay: "'P052','C059','Nimbus Roman','Liberation Serif','DejaVu Serif','Noto Serif',serif",
  serifBody: "'C059','Nimbus Roman','Liberation Serif','DejaVu Serif','Noto Serif',serif",
  nonLatinSans: "'Noto Sans Arabic','Noto Sans Devanagari','Noto Sans','DejaVu Sans',sans-serif",
  nonLatinSerif: "'Noto Serif','Noto Naskh Arabic','DejaVu Serif',serif",
};

const LATIN_LANGUAGES = new Set(["en", "es", "fr", "de", "pt", "it", "nl", "sv", "da", "no", "fi", "pl", "cs", "hu", "ro", "tr", "id", "ms", "vi", "sw", "tl", "hr", "sk", "sl", "et", "lv", "lt", "is", "ca", "eu", "ga", "cy", "af", "zu", "xh"]);

function isLatin(language: string | null | undefined): boolean {
  return LATIN_LANGUAGES.has(languageBase(language));
}

// ── Safe areas ───────────────────────────────────────────────────────────────

interface SafeArea {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/**
 * Platform safe zones. Reels/Stories overlay the bottom ~20% with the caption
 * and action rail and the top ~12% with the header, so the card keeps its
 * content out of both.
 */
export function safeAreaFor(aspectRatio: string): SafeArea {
  switch (aspectRatio) {
    case "9:16":
      return { top: 0.13, right: 0.07, bottom: 0.21, left: 0.07 };
    case "4:5":
      return { top: 0.08, right: 0.07, bottom: 0.17, left: 0.07 };
    case "1:1":
      return { top: 0.08, right: 0.08, bottom: 0.12, left: 0.08 };
    default:
      return { top: 0.07, right: 0.05, bottom: 0.09, left: 0.05 };
  }
}

// ── Style selection ──────────────────────────────────────────────────────────

const VIDEO_STYLE_HINTS: Array<[EndCardStyleId, RegExp]> = [
  ["cinematic", /\b(cinematic|anamorphic|film|epic|dramatic|noir|golden hour|dof|shallow)\b/i],
  ["futuristic", /\b(neon|futurist|sci-?fi|tech|hologram|cyber|data)\b/i],
  ["luxury", /\b(luxur|premium|elegant|marble|gold|opulent|haute)\b/i],
  ["minimalist", /\b(minimal|clean|white|simple|airy|scandi)\b/i],
  ["editorial", /\b(editorial|warm|natural light|organic|lifestyle|soft|documentary)\b/i],
  ["vibrant", /\b(vibrant|punchy|energetic|bold|colourful|colorful|playful|dynamic)\b/i],
];

const SECTOR_STYLES: Record<Sector, EndCardStyleId[]> = {
  education: ["futuristic", "editorial", "cinematic"],
  technology: ["futuristic", "minimalist", "cinematic"],
  automotive: ["cinematic", "futuristic", "luxury"],
  energy: ["cinematic", "industrial" as EndCardStyleId, "futuristic"].filter((s): s is EndCardStyleId => STYLE_IDS.includes(s as EndCardStyleId)),
  property: ["editorial", "luxury", "minimalist"],
  health: ["minimalist", "editorial", "luxury"],
  food: ["editorial", "vibrant", "luxury"],
  retail: ["vibrant", "editorial", "minimalist"],
  finance: ["luxury", "cinematic", "minimalist"],
  industrial: ["cinematic", "futuristic", "minimalist"],
  creative: ["editorial", "vibrant", "minimalist"],
  generic: ["cinematic", "editorial", "minimalist", "futuristic"],
};

function hashString(value: string): number {
  let h = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

export interface StyleSelectionInput {
  styleChoice: EndCardStyleChoice;
  sector: Sector;
  videoStyle?: string | null;
  brandAccent?: string | null;
  seed: string;
  headline?: string;
}

/**
 * Pick the visual direction. An explicit choice always wins; otherwise the
 * footage style is the strongest signal, then the sector, and brand lightness
 * rules out directions that would fight the brand (a light brand never gets a
 * near-black luxury card by accident).
 */
export function chooseEndCardStyle(input: StyleSelectionInput): EndCardStyleId {
  if (input.styleChoice !== "auto") return input.styleChoice;

  const haystack = `${input.videoStyle ?? ""} ${input.headline ?? ""}`;
  const hints = VIDEO_STYLE_HINTS.filter(([, re]) => re.test(haystack)).map(([id]) => id);
  const sectorPicks = SECTOR_STYLES[input.sector] ?? SECTOR_STYLES.generic;

  let candidates = [...new Set([...hints, ...sectorPicks])];
  if (candidates.length === 0) candidates = STYLE_IDS;

  // A very light brand colour reads better on a light canvas.
  const accent = input.brandAccent ? normaliseHex(input.brandAccent, "#000000") : null;
  if (accent && relativeLuminance(accent) > 0.72) {
    const lighter = candidates.filter((s) => s === "minimalist" || s === "editorial" || s === "vibrant");
    if (lighter.length > 0) candidates = lighter;
  }

  const seed = hashString(`${input.seed}:${input.sector}:${input.styleChoice}`);
  return candidates[seed % candidates.length]!;
}

// ── Palettes ─────────────────────────────────────────────────────────────────

export interface DesignPalette {
  bg: string;
  bgAlt: string;
  accent: string;
  accentAlt: string;
  text: string;
  muted: string;
  onAccent: string;
  surface: string;
  hairline: string;
  glow: string;
  isLight: boolean;
}

function baseAccent(content: EndCardContent): string {
  return normaliseHex(content.palette.accent, "#d4a24a");
}

export function paletteForStyle(style: EndCardStyleId, content: EndCardContent, seed: number): DesignPalette {
  const accent = baseAccent(content);
  const secondary = normaliseHex(content.palette.bgAlt, darken(accent, 0.4));
  const drift = (seed % 3) - 1; // -1 | 0 | 1 keeps repeated cards from looking identical

  const build = (bg: string, bgAlt: string, accentMain: string, accentAlt: string): DesignPalette => {
    const isLight = relativeLuminance(bgAlt) > 0.45;
    const text = ensureContrast(pickTextColor(bgAlt), bgAlt, 7);
    const accentSafe = ensureContrast(accentMain, bgAlt, 3.2);
    return {
      bg,
      bgAlt,
      accent: accentSafe,
      accentAlt: ensureContrast(accentAlt, bgAlt, 3),
      text,
      muted: mix(text, bgAlt, 0.42),
      onAccent: ensureContrast(pickTextColor(accentSafe), accentSafe, 4.5),
      surface: mix(bgAlt, text, isLight ? 0.06 : 0.08),
      hairline: mix(bgAlt, text, 0.28),
      glow: accentSafe,
      isLight,
    };
  };

  switch (style) {
    case "futuristic": {
      const navy = mix("#05091c", accent, 0.12 + drift * 0.03);
      const navyAlt = mix("#0a1e3d", accent, 0.2);
      const gold = ensureContrast(mix(accent, "#f3c96b", 0.55), navyAlt, 3.4);
      return build(navy, navyAlt, mix(accent, "#7fd8ff", 0.35), gold);
    }
    case "luxury": {
      const black = mix("#0a0a0b", accent, 0.06);
      const blackAlt = mix("#141210", accent, 0.1);
      const gold = ensureContrast(mix(accent, "#d9b26a", 0.7), blackAlt, 3.4);
      return build(black, blackAlt, gold, lighten(gold, 0.25));
    }
    case "minimalist": {
      const paper = mix("#f8f7f5", accent, 0.03);
      const paperAlt = mix("#ffffff", accent, 0.02);
      return build(paper, paperAlt, ensureContrast(darken(accent, 0.28), paperAlt, 4.5), mix(accent, "#000000", 0.5));
    }
    case "editorial": {
      const paper = mix("#f4ede2", accent, 0.05);
      const paperAlt = mix("#fbf7f0", accent, 0.03);
      const ink = ensureContrast(mix("#201d19", accent, 0.12), paperAlt, 9);
      const rust = ensureContrast(mix(accent, "#a04b2a", 0.45), paperAlt, 4.5);
      const p = build(paper, paperAlt, rust, ink);
      return { ...p, text: ink };
    }
    case "vibrant": {
      const one = mix(accent, "#4b1fd6", 0.45);
      const two = mix(secondary, "#ff2e93", 0.42);
      const p = build(one, two, "#ffffff", lighten(accent, 0.4));
      return { ...p, onAccent: ensureContrast(darken(accent, 0.35), "#ffffff", 4.5) };
    }
    case "cinematic":
    default: {
      const deep = mix("#04101a", accent, 0.14 + drift * 0.03);
      const deepAlt = mix("#0b2630", accent, 0.26);
      return build(deep, deepAlt, ensureContrast(mix(accent, "#3ff0d0", 0.35), deepAlt, 3.2), accent);
    }
  }
}

// ── Geometry + typography ────────────────────────────────────────────────────

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface TextBlock extends Box {
  text: string;
  fontSize: number;
  letterSpacing: number;
  font: string;
  weight: number;
  italic: boolean;
  fill: string;
}

export type CtaShape = "pill" | "rounded" | "outline" | "band";

export interface EndCardDesign {
  style: EndCardStyleId;
  styleExplicit: boolean;
  aspectRatio: string;
  dims: { width: number; height: number };
  unit: number;
  align: "left" | "center";
  rtl: boolean;
  palette: DesignPalette;
  sector: Sector;
  seed: number;
  safe: SafeArea;
  contentBox: Box;
  blocks: {
    logo: Box | null;
    monogram: (Box & { initials: string }) | null;
    brand: TextBlock | null;
    headline: TextBlock[];
    rule: Box | null;
    cta: { box: Box; text: TextBlock; shape: CtaShape; radius: number };
    website: TextBlock | null;
  };
  fonts: { headline: string; brand: string; body: string };
  headlineFontSize: number;
  brandFontSize: number;
  ctaFontSize: number;
  websiteFontSize: number;
  headlineLines: string[];
  accentLine: number | null;
  hasCustomLogo: boolean;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Conservative advance-width estimate (errs wide so text never clips). */
export function estimateTextWidth(text: string, fontSize: number, opts: { bold?: boolean; tracking?: number } = {}): number {
  const factor = opts.bold ? 0.6 : 0.535;
  const chars = [...text].length;
  return chars * fontSize * factor + Math.max(0, chars - 1) * fontSize * (opts.tracking ?? 0);
}

function wrapText(text: string, fontSize: number, maxWidth: number, opts: { bold?: boolean; tracking?: number } = {}): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (estimateTextWidth(candidate, fontSize, opts) <= maxWidth || !current) current = candidate;
    else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines;
}

function initialsOf(brandName: string): string {
  const words = brandName.replace(/[^A-Za-z0-9\u00c0-\u024f ]/g, " ").split(/\s+/).filter(Boolean);
  if (words.length === 0) return "BG";
  if (words.length === 1) return words[0]!.slice(0, 1).toUpperCase();
  return (words[0]![0]! + words[1]![0]!).toUpperCase();
}

export interface BuildDesignInput {
  content: EndCardContent;
  headlineLines: { line1: string; line2: string | null };
  dims: { width: number; height: number };
  aspectRatio: string;
  styleChoice: EndCardStyleChoice;
  language?: string | null;
  sector?: Sector;
  brandAccent?: string | null;
  videoStyle?: string | null;
  seed?: string;
  /** Independent end-card logo size multiplier (1 = the larger default). */
  logoScale?: number;
}

/**
 * Resolve the whole frame: which direction, which colours, where each element
 * sits. Deterministic for a given input, so the preview, the render and a
 * later re-apply of the end card all produce the identical frame.
 */
export function buildEndCardDesign(input: BuildDesignInput): EndCardDesign {
  const { content, dims, aspectRatio } = input;
  const seed = hashString(input.seed ?? `${content.brandName}:${content.headline}`);
  const styleChoice = normalizeStyleChoice(input.styleChoice);
  const style = chooseEndCardStyle({
    styleChoice,
    sector: input.sector ?? "generic",
    videoStyle: input.videoStyle,
    brandAccent: input.brandAccent ?? content.palette.accent,
    seed: `${seed}`,
    headline: `${input.headlineLines.line1} ${input.headlineLines.line2 ?? ""}`,
  });
  const palette = paletteForStyle(style, content, seed);
  const safe = safeAreaFor(aspectRatio);

  const rtl = isRtlLanguage(input.language);
  const latin = isLatin(input.language);
  const unit = Math.min(dims.width, dims.height) / 1000;

  const align: "left" | "center" =
    style === "vibrant" ? "center" : style === "minimalist" ? "left" : style === "editorial" ? "left" : "left";

  // Fonts per direction.
  const fonts =
    style === "futuristic" || style === "luxury" || style === "editorial"
      ? { headline: latin ? FONTS.serifDisplay : FONTS.nonLatinSerif, brand: latin ? FONTS.serifBody : FONTS.nonLatinSerif, body: latin ? FONTS.serifBody : FONTS.nonLatinSerif }
      : { headline: latin ? FONTS.sansDisplay : FONTS.nonLatinSans, brand: latin ? FONTS.sansBody : FONTS.nonLatinSans, body: latin ? FONTS.sansBody : FONTS.nonLatinSans };

  const headlineWeight = style === "minimalist" ? 500 : 700;
  const accentItalic = style === "editorial" || style === "luxury" || style === "futuristic";

  const safeBox: Box = {
    x: dims.width * safe.left,
    y: dims.height * safe.top,
    w: dims.width * (1 - safe.left - safe.right),
    h: dims.height * (1 - safe.top - safe.bottom),
  };

  // Content column: how wide the type may run before it looks like a wall.
  const columnFraction = aspectRatio === "9:16" ? 0.94 : aspectRatio === "16:9" ? 0.6 : 0.88;
  const contentW = Math.min(safeBox.w, dims.width * columnFraction);
  const contentX = align === "center" ? safeBox.x + (safeBox.w - contentW) / 2 : safeBox.x + (rtl && aspectRatio === "16:9" ? 0 : 0);

  // ── Base type scale ────────────────────────────────────────────────────────
  // The logo is the brand signature on the card: default it generously
  // (it used to be a 72/1000 stamp that read as a favicon on a 16:9 frame) and
  // let the studio scale it further with its own slider.
  const logoScale = Math.min(2.5, Math.max(0.5, Number.isFinite(input.logoScale) ? (input.logoScale as number) : 1));
  const logoH = Math.round(118 * unit * logoScale);
  const brandFontSize = Math.round(30 * unit);
  const brandTracking = 0.16;
  const ctaFontSize = Math.round(33 * unit);
  const websiteFontSize = Math.round(29 * unit);
  const ctaH = Math.round(86 * unit);
  const baseHeadline = Math.round((aspectRatio === "9:16" || aspectRatio === "4:5" ? 116 : 118) * unit);
  const lineHeight = 1.02;

  // Headline: shrink until the composed lines fit the column, never below a
  // readable floor (the wrap takes over with a third line instead).
  const lines: string[] = [];
  let headlineFontSize = baseHeadline;
  let wrapped: string[] = [];
  for (let attempt = 0; attempt < 24; attempt += 1) {
    const tracking = -0.02;
    const first = input.headlineLines.line1;
    const second = input.headlineLines.line2;
    wrapped = wrapText(first, headlineFontSize, contentW, { bold: headlineWeight >= 600, tracking });
    if (second) {
      const secondLines = wrapText(second, headlineFontSize, contentW, { bold: headlineWeight >= 600, tracking });
      wrapped = [...wrapped, ...secondLines];
    }
    const maxWidth = Math.max(...wrapped.map((l) => estimateTextWidth(l, headlineFontSize, { bold: headlineWeight >= 600, tracking })), 0);
    if (wrapped.length <= 3 && maxWidth <= contentW) break;
    headlineFontSize = Math.round(headlineFontSize * 0.94);
  }
  lines.push(...wrapped);
  headlineFontSize = Math.max(headlineFontSize, Math.round(44 * unit));

  const headlineBlockH = lines.length * headlineFontSize * lineHeight;
  const brandH = brandFontSize * 1.1;
  const logoBlockH = content.logoSignedUrl ? logoH : (content.brandName ? logoH * 0.86 : 0);

  const gapAfterLogo = Math.round(26 * unit);
  const gapAfterBrand = Math.round(30 * unit);
  const gapAfterHeadline = Math.round(46 * unit);
  const gapAfterCta = Math.round(26 * unit);

  const showBrand = Boolean(content.brandName) && style !== "minimalist" ? true : Boolean(content.brandName);
  const stackHeight =
    logoBlockH + gapAfterLogo + (showBrand ? brandH + gapAfterBrand : 0) + headlineBlockH + gapAfterHeadline +
    ctaH + (content.website ? gapAfterCta + websiteFontSize * 1.2 : 0);

  // If the stack is taller than the safe area, scale the whole composition down.
  const fit = Math.min(1, safeBox.h / Math.max(1, stackHeight));
  const s = fit < 1 ? Math.max(0.62, fit) : 1;
  const totalH = stackHeight * s;
  let cursorY = safeBox.y + Math.max(0, (safeBox.h - totalH) / 2);

  // ── Place elements ─────────────────────────────────────────────────────────
  const alignX = (w: number): number => (align === "center" ? contentX + (contentW - w) / 2 : contentX);

  let logoScaledH = logoBlockH * s;
  let logoBox: Box | null = null;
  let monogram: (Box & { initials: string }) | null = null;
  if (content.logoSignedUrl) {
    // Keep the logo's proportions: the box is square and the renderer uses
    // preserveAspectRatio, so a wide wordmark is never stretched.
    const boxW = Math.round(Math.min(contentW, logoScaledH * 2.6));
    logoBox = { x: alignX(boxW), y: Math.round(cursorY), w: boxW, h: Math.round(logoScaledH) };
  } else if (content.brandName) {
    const size = Math.round(logoScaledH);
    monogram = { x: alignX(size), y: Math.round(cursorY), w: size, h: size, initials: initialsOf(content.brandName) };
  }
  cursorY += logoScaledH + gapAfterLogo * s;

  let brandBlock: TextBlock | null = null;
  if (showBrand) {
    const tracking = style === "minimalist" || style === "editorial" ? 0.2 : brandTracking;
    const text = style === "editorial" || style === "luxury" || style === "minimalist" ? content.brandName.toUpperCase() : content.brandName.toUpperCase();
    const width = Math.min(contentW, estimateTextWidth(text, brandFontSize * s, { tracking }));
    brandBlock = {
      text,
      x: alignX(width),
      y: cursorY,
      w: width,
      h: brandH * s,
      fontSize: Math.round(brandFontSize * s),
      letterSpacing: tracking,
      font: fonts.brand,
      weight: style === "minimalist" ? 500 : 600,
      italic: false,
      fill: style === "vibrant" ? ensureContrast(palette.text, palette.bgAlt, 4.5) : palette.muted,
    };
    cursorY += brandH * s + gapAfterBrand * s;
  }

  const headlineBlocks: TextBlock[] = [];
  lines.forEach((line, index) => {
    const isAccentLine = input.headlineLines.line2 != null && index >= wrapText(input.headlineLines.line1, headlineFontSize, contentW, { bold: headlineWeight >= 600, tracking: -0.02 }).length;
    const italic = accentItalic && isAccentLine;
    const tracking = -0.02;
    const width = Math.min(contentW, estimateTextWidth(line, headlineFontSize * s, { bold: headlineWeight + (italic ? 0 : 0) >= 600, tracking }));
    headlineBlocks.push({
      text: line,
      x: alignX(width),
      y: cursorY,
      w: width,
      h: headlineFontSize * s * lineHeight,
      fontSize: Math.round(headlineFontSize * s),
      letterSpacing: tracking,
      font: fonts.headline,
      weight: italic ? 500 : headlineWeight,
      italic,
      fill: italic ? palette.accent : palette.text,
    });
    cursorY += headlineFontSize * s * lineHeight;
  });

  cursorY += gapAfterHeadline * s;

  // CTA
  const ctaShape: CtaShape =
    style === "minimalist" ? "band" : style === "luxury" ? "rounded" : style === "editorial" ? "pill" : style === "futuristic" ? "pill" : "pill";
  const ctaPadX = Math.round((ctaShape === "band" ? 0 : 44) * unit * s);
  const ctaTextW = Math.min(contentW - ctaPadX * 2, estimateTextWidth(content.cta, ctaFontSize * s, { bold: true, tracking: 0.01 }));
  const ctaW = ctaShape === "band" ? ctaTextW : ctaTextW + ctaPadX * 2;
  const ctaBox: Box = { x: alignX(ctaW), y: Math.round(cursorY), w: Math.round(ctaW), h: Math.round(ctaH * s) };
  const ctaBlock = {
    box: ctaBox,
    shape: ctaShape,
    radius: ctaShape === "rounded" ? Math.round(18 * unit * s) : Math.round(ctaBox.h / 2),
    text: {
      text: content.cta,
      x: ctaBox.x + ctaBox.w / 2,
      y: ctaBox.y + ctaBox.h / 2,
      w: ctaTextW,
      h: ctaFontSize * s,
      fontSize: Math.round(ctaFontSize * s),
      letterSpacing: 0.01,
      font: fonts.body,
      weight: 700,
      italic: false,
      fill:
        ctaShape === "band"
          ? palette.accent
          : style === "vibrant"
            ? ensureContrast(darken(palette.accent, 0.45), "#ffffff", 4.5)
            : palette.onAccent,
    } as TextBlock,
  };
  cursorY += ctaBox.h + gapAfterCta * s;

  let websiteBlock: TextBlock | null = null;
  if (content.website) {
    const fontSize = Math.round(websiteFontSize * s);
    const width = Math.min(contentW, estimateTextWidth(content.website, fontSize, { tracking: 0.01 }));
    websiteBlock = {
      text: content.website,
      x: alignX(width),
      y: Math.round(cursorY),
      w: width,
      h: fontSize * 1.2,
      fontSize,
      letterSpacing: 0.01,
      font: fonts.body,
      weight: 400,
      italic: false,
      fill: style === "minimalist" || style === "editorial" ? palette.muted : ensureContrast(mix(palette.text, palette.bgAlt, 0.25), palette.bgAlt, 4.5),
    };
  }

  const rule: Box | null =
    style === "editorial" || style === "luxury" || style === "minimalist"
      ? {
          x: alignX(Math.round(64 * unit * s)),
          y: Math.round((brandBlock?.y ?? (logoBox?.y ?? safeBox.y)) + brandH * s + 14 * unit * s),
          w: Math.round(64 * unit * s),
          h: Math.max(2, Math.round(3 * unit * s)),
        }
      : null;

  return {
    style,
    styleExplicit: styleChoice !== "auto",
    aspectRatio,
    dims,
    unit,
    align,
    rtl,
    palette,
    sector: input.sector ?? "generic",
    seed,
    safe,
    contentBox: { x: contentX, y: safeBox.y, w: contentW, h: safeBox.h },
    blocks: {
      logo: logoBox,
      monogram,
      brand: brandBlock,
      headline: headlineBlocks,
      rule,
      cta: ctaBlock,
      website: websiteBlock,
    },
    fonts,
    headlineFontSize: Math.round(headlineFontSize * s),
    brandFontSize: Math.round(brandFontSize * s),
    ctaFontSize: Math.round(ctaFontSize * s),
    websiteFontSize: Math.round(websiteFontSize * s),
    headlineLines: lines,
    accentLine: input.headlineLines.line2 ? wrapText(input.headlineLines.line1, headlineFontSize, contentW, { bold: headlineWeight >= 600, tracking: -0.02 }).length : null,
    hasCustomLogo: Boolean(input.content.logoSignedUrl),
  };
}

/** True when any two element boxes intersect (used by the design tests). */
export function designHasOverlap(design: EndCardDesign): boolean {
  const boxes: Box[] = [];
  if (design.blocks.logo) boxes.push(design.blocks.logo);
  if (design.blocks.monogram) boxes.push(design.blocks.monogram);
  if (design.blocks.brand) boxes.push(design.blocks.brand);
  for (const h of design.blocks.headline) boxes.push(h);
  boxes.push(design.blocks.cta.box);
  if (design.blocks.website) boxes.push(design.blocks.website);
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      const a = boxes[i]!;
      const b = boxes[j]!;
      const overlapX = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
      const overlapY = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
      // A few pixels of line-box rounding is not an overlap.
      if (overlapX > 4 && overlapY > 4) return true;
    }
  }
  return false;
}

/** True when every element sits inside the platform safe area. */
export function designRespectsSafeArea(design: EndCardDesign): boolean {
  const { width, height } = design.dims;
  const left = width * design.safe.left - 1;
  const right = width * (1 - design.safe.right) + 1;
  const top = height * design.safe.top - 1;
  const bottom = height * (1 - design.safe.bottom) + 1;
  const boxes: Box[] = [];
  if (design.blocks.logo) boxes.push(design.blocks.logo);
  if (design.blocks.monogram) boxes.push(design.blocks.monogram);
  if (design.blocks.brand) boxes.push(design.blocks.brand);
  for (const h of design.blocks.headline) boxes.push(h);
  boxes.push(design.blocks.cta.box);
  if (design.blocks.website) boxes.push(design.blocks.website);
  return boxes.every((b) => b.x >= left && b.x + b.w <= right && b.y >= top && b.y + b.h <= bottom);
}

// ── Motion ───────────────────────────────────────────────────────────────────

function easeOutCubic(x: number): number {
  const t = Math.max(0, Math.min(1, x));
  return 1 - Math.pow(1 - t, 3);
}

/** Progress within a window [start, end], eased. */
function windowed(p: number, start: number, end: number): number {
  if (end <= start) return p >= end ? 1 : 0;
  return easeOutCubic((p - start) / (end - start));
}

const MOTION = {
  // Walls, ribbons and glows: purely decorative, they may keep moving.
  decor: [0.0, 0.45],
  // Everything the viewer has to READ is timed in absolute seconds, not as a
  // fraction of the card. The card is short and its first ~0.6s is eaten by the
  // crossfade from the last scene, so a proportional reveal pushed the CTA and
  // URL so late that there was no time left to read them. With absolute times
  // the whole message has settled inside the first second of the card, whatever
  // duration the user picked.
  logo: [0.04, 0.30],
  brand: [0.10, 0.40],
  headline1: [0.14, 0.50],
  headline2: [0.22, 0.64],
  cta: [0.32, 0.80],
  website: [0.42, 0.95],
  // The closing light sweep stays proportional so it always lands at the end.
  sweep: [0.55, 0.98],
  ambient: [0.0, 1.0],
} as const;

/** Fraction-of-card windows used by the purely decorative passes. */
const FRACTIONAL_WINDOWS = new Set<keyof typeof MOTION>(["sweep", "ambient"]);

/** Card length assumed by previews, where no real duration is known yet. */
const DEFAULT_CARD_SECONDS = 3;

/**
 * Turn a MOTION window into the 0..1 progress range for a card of `durationSec`.
 * Readable elements are declared in seconds, so they settle at the same moment
 * no matter how long the card is; decorative windows stay proportional.
 */
function motionWindow(key: keyof typeof MOTION, durationSec: number): readonly [number, number] {
  const w = MOTION[key] as readonly [number, number];
  if (FRACTIONAL_WINDOWS.has(key)) return w;
  const dur = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : DEFAULT_CARD_SECONDS;
  const a = Math.min(1, w[0] / dur);
  const b = Math.min(1, w[1] / dur);
  return [a, Math.max(a + 1e-4, b)];
}

// ── Scene rendering ──────────────────────────────────────────────────────────

export interface LogoLayer {
  /** Raw RGBA pixels, already fitted into the logo box (proportions intact). */
  data: Buffer;
  width: number;
  height: number;
}

export interface RenderFrameOptions {
  /** The customer's logo, pre-fitted to the design's logo box. */
  logoLayer?: LogoLayer | null;
  /** Set false to render the settled frame (preview / still). */
  animate?: boolean;
  /** Length of the card in seconds - drives when the copy has fully settled. */
  durationSec?: number;
}

/**
 * Fit the customer's original logo inside the design's logo box, keeping its
 * transparency, proportions and resolution - never stretched, never re-tinted.
 */
export async function prepareLogoLayer(logoBuffer: Buffer | null, box: Box | null): Promise<LogoLayer | null> {
  if (!logoBuffer || !box) return null;
  try {
    const target = await sharp(logoBuffer)
      .rotate()
      .resize({ width: Math.max(1, Math.round(box.w)), height: Math.max(1, Math.round(box.h)), fit: "inside", background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .ensureAlpha()
      .png()
      .toBuffer();
    const { data, info } = await sharp(target).raw().toBuffer({ resolveWithObject: true });
    return { data: Buffer.from(data), width: info.width, height: info.height };
  } catch {
    return null;
  }
}

/** Scale a logo layer's alpha channel in place (for the fade-in). */
function fadeLogoLayer(layer: LogoLayer, factor: number): Buffer {
  const out = Buffer.allocUnsafe(layer.data.length);
  layer.data.copy(out);
  const a = Math.max(0, Math.min(1, factor));
  for (let i = 3; i < out.length; i += 4) out[i] = Math.round(out[i]! * a);
  return out;
}

interface Ctx {
  d: EndCardDesign;
  p: number;
  /** Progress window for a MOTION key, resolved against this card's length. */
  win: (key: keyof typeof MOTION) => readonly [number, number];
  W: number;
  H: number;
  u: number;
}

function textEl(
  block: TextBlock,
  opts: { opacity?: number; dy?: number; anchor?: "start" | "middle" | "end"; x?: number } = {},
): string {
  const opacity = opts.opacity ?? 1;
  if (opacity <= 0.001) return "";
  const y = block.y + block.h * 0.74 + (opts.dy ?? 0);
  const anchor = opts.anchor ?? "start";
  const x = opts.x ?? block.x;
  return `<text x="${x.toFixed(2)}" y="${y.toFixed(2)}" font-family="${block.font}" font-size="${block.fontSize}" font-weight="${block.weight}"${
    block.italic ? ' font-style="italic"' : ""
  } letter-spacing="${(block.letterSpacing * block.fontSize).toFixed(2)}" fill="${block.fill}" opacity="${opacity.toFixed(3)}" text-anchor="${anchor}" xml:space="preserve">${escapeXml(
    block.text,
  )}</text>`;
}

function defsBase(c: Ctx): string {
  const { d, W, H } = c;
  const pal = d.palette;
  return `
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="${pal.bg}"/>
      <stop offset="1" stop-color="${pal.bgAlt}"/>
    </linearGradient>
    <radialGradient id="glow" cx="50%" cy="50%" r="50%">
      <stop offset="0" stop-color="${pal.glow}" stop-opacity="0.55"/>
      <stop offset="0.55" stop-color="${pal.glow}" stop-opacity="0.16"/>
      <stop offset="1" stop-color="${pal.glow}" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="accentGrad" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="${pal.accent}"/>
      <stop offset="1" stop-color="${pal.accentAlt}"/>
    </linearGradient>
    <linearGradient id="sweepGrad" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0" stop-color="#ffffff" stop-opacity="0"/>
      <stop offset="0.5" stop-color="#ffffff" stop-opacity="0.16"/>
      <stop offset="1" stop-color="#ffffff" stop-opacity="0"/>
    </linearGradient>
    <linearGradient id="lineGrad" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0" stop-color="${pal.accent}" stop-opacity="0"/>
      <stop offset="0.35" stop-color="${pal.accent}" stop-opacity="0.85"/>
      <stop offset="1" stop-color="${pal.accentAlt}" stop-opacity="0.1"/>
    </linearGradient>
    <clipPath id="frame"><rect x="0" y="0" width="${W}" height="${H}"/></clipPath>
  </defs>`;
}

// ── Style scenes ─────────────────────────────────────────────────────────────

function sceneCinematic(c: Ctx): { background: string; decor: string; surface: string } {
  const { d, p, W, H, u } = c;
  const pal = d.palette;
  const draw = windowed(p, ...c.win("decor"));
  const drift = Math.sin(p * Math.PI) * 40 * u;

  const ribbons = `
    <g opacity="${(0.9 * draw).toFixed(3)}">
      <path d="M ${-0.1 * W} ${0.86 * H} C ${0.22 * W} ${0.62 * H}, ${0.52 * W} ${0.98 * H}, ${1.1 * W} ${0.66 * H}"
            fill="none" stroke="url(#lineGrad)" stroke-width="${(3 * u).toFixed(1)}" opacity="0.85"
            stroke-dasharray="${(1.8 * W).toFixed(0)}" stroke-dashoffset="${((1 - draw) * 1.8 * W).toFixed(0)}"/>
      <path d="M ${-0.1 * W} ${0.93 * H} C ${0.24 * W} ${0.7 * H}, ${0.54 * W} ${1.04 * H}, ${1.1 * W} ${0.74 * H}"
            fill="none" stroke="${withAlpha(pal.accent, 0.35)}" stroke-width="${(1.6 * u).toFixed(1)}"
            stroke-dasharray="${(1.8 * W).toFixed(0)}" stroke-dashoffset="${((1 - draw) * 1.8 * W).toFixed(0)}"/>
      <path d="M ${-0.1 * W} ${0.14 * H} C ${0.3 * W} ${0.02 * H}, ${0.62 * W} ${0.24 * H}, ${1.1 * W} ${0.02 * H}"
            fill="none" stroke="${withAlpha(pal.accent, 0.5)}" stroke-width="${(2.2 * u).toFixed(1)}"
            stroke-dasharray="${(1.6 * W).toFixed(0)}" stroke-dashoffset="${((1 - draw) * 1.6 * W).toFixed(0)}"/>
    </g>`;

  const background = `
    <rect width="${W}" height="${H}" fill="url(#bg)"/>
    <ellipse cx="${0.28 * W + drift}" cy="${0.3 * H}" rx="${0.6 * W}" ry="${0.6 * H}" fill="url(#glow)" opacity="${(0.85 * windowed(p, 0, 0.5)).toFixed(3)}"/>
    <ellipse cx="${0.86 * W - drift}" cy="${0.82 * H}" rx="${0.45 * W}" ry="${0.45 * H}" fill="url(#glow)" opacity="${(0.5 * windowed(p, 0.1, 0.8)).toFixed(3)}"/>`;

  return { background, decor: ribbons, surface: "" };
}

function sceneFuturistic(c: Ctx): { background: string; decor: string; surface: string } {
  const { d, p, W, H, u } = c;
  const pal = d.palette;
  const draw = windowed(p, ...c.win("decor"));
  const horizon = 0.62 * H;

  const gridLines: string[] = [];
  for (let i = 1; i <= 9; i += 1) {
    const x = (i / 10) * W;
    gridLines.push(
      `<line x1="${(W / 2).toFixed(1)}" y1="${horizon.toFixed(1)}" x2="${x.toFixed(1)}" y2="${H}" stroke="${withAlpha(pal.accent, 0.16)}" stroke-width="${(1 * u).toFixed(1)}"/>`,
    );
  }
  for (let i = 1; i <= 7; i += 1) {
    const y = horizon + Math.pow(i / 7, 2.1) * (H - horizon);
    gridLines.push(
      `<line x1="0" y1="${y.toFixed(1)}" x2="${W}" y2="${y.toFixed(1)}" stroke="${withAlpha(pal.accent, 0.12)}" stroke-width="${(1 * u).toFixed(1)}"/>`,
    );
  }

  const curve = `
    <g opacity="${(0.95 * draw).toFixed(3)}">
      <path d="M ${0.34 * W} ${0.78 * H} C ${0.52 * W} ${0.66 * H}, ${0.62 * W} ${0.5 * H}, ${0.78 * W} ${0.44 * H} C ${0.9 * W} ${0.4 * H}, ${1.02 * W} ${0.44 * H}, ${1.06 * W} ${0.4 * H}"
            fill="none" stroke="${pal.accentAlt}" stroke-width="${(3.2 * u).toFixed(1)}" opacity="0.9"
            stroke-dasharray="${(1.4 * W).toFixed(0)}" stroke-dashoffset="${((1 - draw) * 1.4 * W).toFixed(0)}"/>
      <path d="M ${0.34 * W} ${0.84 * H} C ${0.54 * W} ${0.72 * H}, ${0.64 * W} ${0.58 * H}, ${0.8 * W} ${0.52 * H} C ${0.92 * W} ${0.48 * H}, ${1.0 * W} ${0.52 * H}, ${1.06 * W} ${0.48 * H}"
            fill="none" stroke="${withAlpha(pal.accentAlt, 0.45)}" stroke-width="${(1.8 * u).toFixed(1)}"
            stroke-dasharray="${(1.4 * W).toFixed(0)}" stroke-dashoffset="${((1 - draw) * 1.4 * W).toFixed(0)}"/>
      <circle cx="${0.78 * W}" cy="${0.44 * H}" r="${(7 * u).toFixed(1)}" fill="${lighten(pal.accentAlt, 0.4)}" opacity="${(0.9 * draw).toFixed(3)}"/>
      <circle cx="${0.78 * W}" cy="${0.44 * H}" r="${(20 * u).toFixed(1)}" fill="none" stroke="${withAlpha(pal.accentAlt, 0.4)}" stroke-width="${(1.4 * u).toFixed(1)}" opacity="${(0.8 * draw).toFixed(3)}"/>
    </g>`;

  const glyphs = ["∫", "f(x)", "y = x²", "∑", "π"].map((g, i) => {
    const x = [0.08, 0.62, 0.86, 0.14, 0.72][i]! * W;
    const y = [0.16, 0.12, 0.3, 0.44, 0.2][i]! * H;
    return `<text x="${x.toFixed(0)}" y="${y.toFixed(0)}" font-family="${FONTS.serifDisplay}" font-size="${(30 + i * 4) * u}" fill="${withAlpha(pal.accentAlt, 0.18)}" opacity="${(0.9 * draw).toFixed(3)}" transform="rotate(${i % 2 ? -6 : 8} ${x.toFixed(0)} ${y.toFixed(0)})">${escapeXml(g)}</text>`;
  }).join("");

  const background = `
    <rect width="${W}" height="${H}" fill="url(#bg)"/>
    <ellipse cx="${0.74 * W}" cy="${0.34 * H}" rx="${0.5 * W}" ry="${0.44 * H}" fill="url(#glow)" opacity="${(0.8 * windowed(p, 0, 0.55)).toFixed(3)}"/>
    <rect x="0" y="${horizon.toFixed(1)}" width="${W}" height="${(H - horizon).toFixed(1)}" fill="${withAlpha(darken(pal.bg, 0.35), 0.55)}" opacity="${draw.toFixed(3)}"/>`;

  return { background, decor: `<g clip-path="url(#frame)">${gridLines.join("")}${curve}${glyphs}</g>`, surface: "" };
}

function sceneLuxury(c: Ctx): { background: string; decor: string; surface: string } {
  const { d, p, W, H, u } = c;
  const pal = d.palette;
  const draw = windowed(p, ...c.win("decor"));
  const pulse = 0.85 + Math.sin(p * Math.PI * 1.6) * 0.12;

  const arcs = [0.34, 0.5, 0.66].map((radius, i) => {
    const r = radius * Math.max(W, H);
    const cx = 0.82 * W;
    const cy = 0.46 * H;
    const circumference = 2 * Math.PI * r;
    return `<circle cx="${cx.toFixed(0)}" cy="${cy.toFixed(0)}" r="${r.toFixed(0)}" fill="none" stroke="${withAlpha(pal.accent, 0.16 - i * 0.03)}" stroke-width="${(1.5 * u).toFixed(1)}" stroke-dasharray="${circumference.toFixed(0)}" stroke-dashoffset="${((1 - draw) * circumference).toFixed(0)}"/>`;
  }).join("");

  const rays = `
    <g opacity="${(0.5 * draw).toFixed(3)}">
      ${[0, 1, 2, 3].map((i) => {
        const angle = -28 + i * 13;
        const len = Math.max(W, H) * 0.9;
        const x2 = 0.84 * W + Math.cos((angle * Math.PI) / 180) * len;
        const y2 = 0.46 * H + Math.sin((angle * Math.PI) / 180) * len;
        return `<line x1="${(0.84 * W).toFixed(0)}" y1="${(0.46 * H).toFixed(0)}" x2="${x2.toFixed(0)}" y2="${y2.toFixed(0)}" stroke="${withAlpha(pal.accent, 0.12)}" stroke-width="${(1.2 * u).toFixed(1)}"/>`;
      }).join("")}
    </g>`;

  const background = `
    <rect width="${W}" height="${H}" fill="url(#bg)"/>
    <rect width="${W}" height="${H}" fill="${withAlpha(darken(pal.bg, 0.5), 0.65)}"/>
    <ellipse cx="${0.84 * W}" cy="${0.46 * H}" rx="${0.42 * W}" ry="${0.42 * H}" fill="url(#glow)" opacity="${(0.5 * pulse * windowed(p, 0, 0.6)).toFixed(3)}"/>`;

  return { background, decor: `<g clip-path="url(#frame)">${rays}${arcs}</g>`, surface: "" };
}

function sceneMinimalist(c: Ctx): { background: string; decor: string; surface: string } {
  const { d, p, W, H, u } = c;
  const pal = d.palette;
  const draw = windowed(p, ...c.win("decor"));

  const hairline = `<line x1="${(0.06 * W).toFixed(0)}" y1="${(0.09 * H).toFixed(0)}" x2="${(0.06 * W + draw * 0.24 * W).toFixed(0)}" y2="${(0.09 * H).toFixed(0)}" stroke="${pal.accent}" stroke-width="${(2.4 * u).toFixed(1)}" opacity="${(0.9 * draw).toFixed(3)}"/>`;
  const block = `<rect x="${(0.7 * W).toFixed(0)}" y="${(0.12 * H).toFixed(0)}" width="${(0.24 * W).toFixed(0)}" height="${(0.76 * H).toFixed(0)}" fill="${withAlpha(pal.accent, 0.05)}" opacity="${draw.toFixed(3)}"/>`;

  const background = `
    <rect width="${W}" height="${H}" fill="url(#bg)"/>
    <ellipse cx="${0.18 * W}" cy="${0.2 * H}" rx="${0.55 * W}" ry="${0.5 * H}" fill="url(#glow)" opacity="${(0.35 * windowed(p, 0, 0.6)).toFixed(3)}"/>`;

  return { background, decor: `${block}${hairline}`, surface: "" };
}

function sceneEditorial(c: Ctx): { background: string; decor: string; surface: string } {
  const { d, p, W, H, u } = c;
  const pal = d.palette;
  const draw = windowed(p, ...c.win("decor"));
  const slide = (1 - draw) * 0.06 * W;

  // A soft architectural arch and a shaft of window light: the "place" feeling
  // of an editorial end frame, drawn instead of photographed.
  const archW = 0.42 * W;
  const archH = 0.86 * H;
  const archX = 0.62 * W + slide;
  const archY = 0.16 * H;
  const arch = `
    <g opacity="${draw.toFixed(3)}">
      <path d="M ${archX.toFixed(0)} ${(archY + archH).toFixed(0)} L ${archX.toFixed(0)} ${(archY + archW / 2).toFixed(0)} A ${(archW / 2).toFixed(0)} ${(archW / 2).toFixed(0)} 0 0 1 ${(archX + archW).toFixed(0)} ${(archY + archW / 2).toFixed(0)} L ${(archX + archW).toFixed(0)} ${(archY + archH).toFixed(0)} Z"
            fill="${withAlpha(darken(pal.bg, 0.14), 0.5)}"/>
      <path d="M ${archX.toFixed(0)} ${(archY + archH).toFixed(0)} L ${archX.toFixed(0)} ${(archY + archW / 2).toFixed(0)} A ${(archW / 2).toFixed(0)} ${(archW / 2).toFixed(0)} 0 0 1 ${(archX + archW).toFixed(0)} ${(archY + archW / 2).toFixed(0)}"
            fill="none" stroke="${withAlpha(pal.accentAlt, 0.22)}" stroke-width="${(1.6 * u).toFixed(1)}"/>
      <polygon points="${(0.5 * W).toFixed(0)},0 ${(0.78 * W + slide).toFixed(0)},0 ${(0.62 * W + slide).toFixed(0)},${H} ${(0.34 * W).toFixed(0)},${H}"
               fill="${withAlpha(lighten(pal.bgAlt, 0.5), 0.55)}" opacity="0.7"/>
    </g>`;

  const background = `
    <rect width="${W}" height="${H}" fill="url(#bg)"/>
    <ellipse cx="${0.16 * W}" cy="${0.24 * H}" rx="${0.5 * W}" ry="${0.46 * H}" fill="url(#glow)" opacity="${(0.3 * windowed(p, 0, 0.6)).toFixed(3)}"/>`;

  return { background, decor: arch, surface: "" };
}

function sceneVibrant(c: Ctx): { background: string; decor: string; surface: string } {
  const { d, p, W, H, u } = c;
  const pal = d.palette;
  const draw = windowed(p, ...c.win("decor"));
  const float = Math.sin(p * Math.PI) * 24 * u;

  const panels = [
    { x: 0.62, y: 0.14, w: 0.3, h: 0.34, r: -12, fill: 0.22 },
    { x: 0.74, y: 0.38, w: 0.26, h: 0.3, r: 10, fill: 0.18 },
    { x: 0.56, y: 0.56, w: 0.34, h: 0.3, r: -6, fill: 0.14 },
  ]
    .map((s, i) => {
      const x = s.x * W;
      const y = s.y * H + float * (i % 2 ? -1 : 1);
      const w = s.w * W;
      const h = s.h * H;
      return `<rect x="${x.toFixed(0)}" y="${y.toFixed(0)}" width="${w.toFixed(0)}" height="${h.toFixed(0)}" rx="${(26 * u).toFixed(0)}"
        fill="${withAlpha("#ffffff", s.fill)}" stroke="${withAlpha("#ffffff", 0.28)}" stroke-width="${(1.6 * u).toFixed(1)}"
        transform="rotate(${s.r} ${(x + w / 2).toFixed(0)} ${(y + h / 2).toFixed(0)})" opacity="${(draw * (0.7 + i * 0.1)).toFixed(3)}"/>`;
    })
    .join("");

  const background = `
    <rect width="${W}" height="${H}" fill="url(#bg)"/>
    <rect width="${W}" height="${H}" fill="${withAlpha(darken(pal.bgAlt, 0.25), 0.35)}"/>
    <ellipse cx="${0.76 * W}" cy="${0.22 * H}" rx="${0.5 * W}" ry="${0.5 * H}" fill="url(#glow)" opacity="${(0.7 * windowed(p, 0, 0.6)).toFixed(3)}"/>`;

  return { background, decor: panels, surface: "" };
}

function sceneFor(style: EndCardStyleId, c: Ctx): { background: string; decor: string; surface: string } {
  switch (style) {
    case "futuristic": return sceneFuturistic(c);
    case "luxury": return sceneLuxury(c);
    case "minimalist": return sceneMinimalist(c);
    case "editorial": return sceneEditorial(c);
    case "vibrant": return sceneVibrant(c);
    case "cinematic":
    default: return sceneCinematic(c);
  }
}

// ── Frame assembly ───────────────────────────────────────────────────────────

export function designSvg(design: EndCardDesign, progress: number, opts: RenderFrameOptions = {}): string {
  const p = Math.max(0, Math.min(1, opts.animate === false ? 1 : progress));
  // Everything readable settles in absolute seconds, so the card's own length
  // decides where those seconds fall on the 0..1 progress timeline.
  const cardDur = Number.isFinite(opts.durationSec) && (opts.durationSec as number) > 0
    ? (opts.durationSec as number)
    : DEFAULT_CARD_SECONDS;
  const win = (key: keyof typeof MOTION): readonly [number, number] => motionWindow(key, cardDur);

  const { width: W, height: H } = design.dims;
  const safeH = H * (1 - design.safe.top - design.safe.bottom);
  const unit = (safeH / 1000) * 1.0;
  const c: Ctx = { d: design, p, win, W, H, u: Math.min(W, H) / 1000 };
  void unit;

  const scene = sceneFor(design.style, c);
  const pal = design.palette;

  // ── Element motion ─────────────────────────────────────────────────────────
  const logoP = windowed(p, ...win("logo"));
  const brandP = windowed(p, ...win("brand"));
  const h1P = windowed(p, ...win("headline1"));
  const h2P = windowed(p, ...win("headline2"));
  const ctaP = windowed(p, ...win("cta"));
  const webP = windowed(p, ...win("website"));
  const sweepP = windowed(p, ...win("sweep"));

  const rise = (t: number, distance: number): number => (1 - t) * distance;

  // ── Logo (or monogram) ─────────────────────────────────────────────────────
  let logoLayer = "";
  const logoBox = design.blocks.logo;
  if (logoBox && opts.logoLayer) {
    // Nothing is drawn behind the logo: no halo, no glow disc, no backdrop.
    // A transparent PNG must sit on the card's own background exactly as the
    // customer exported it, with its own transparency and proportions intact.
    logoLayer = "";
  } else if (design.blocks.monogram) {
    const m = design.blocks.monogram;
    const scale = 0.9 + 0.1 * logoP;
    const size = m.w * scale;
    const x = m.x + (m.w - size) / 2;
    const y = m.y + (m.h - size) / 2 + rise(logoP, 14 * c.u);
    logoLayer = `
      <g opacity="${logoP.toFixed(3)}">
        <rect x="${x.toFixed(2)}" y="${y.toFixed(2)}" width="${size.toFixed(2)}" height="${size.toFixed(2)}" rx="${(size * 0.24).toFixed(2)}" fill="url(#accentGrad)"/>
        <text x="${(x + size / 2).toFixed(2)}" y="${(y + size * 0.66).toFixed(2)}" font-family="${FONTS.sansDisplay}" font-size="${(size * 0.42).toFixed(1)}" font-weight="700" fill="${pal.onAccent}" text-anchor="middle">${escapeXml(m.initials)}</text>
      </g>`;
  }

  // ── Brand line ─────────────────────────────────────────────────────────────
  let brandLayer = "";
  if (design.blocks.brand && brandP > 0.001) {
    brandLayer = textEl(design.blocks.brand, { opacity: brandP, dy: rise(brandP, 12 * c.u) });
  }

  // ── Headline ───────────────────────────────────────────────────────────────
  let headlineLayer = "";
  design.blocks.headline.forEach((block, index) => {
    const isAccent = design.accentLine != null && index >= design.accentLine;
    const t = isAccent ? h2P : h1P;
    if (t <= 0.001) return;
    const centerX = design.align === "center" ? block.x + block.w / 2 : undefined;
    headlineLayer += textEl(block, {
      opacity: t,
      dy: rise(t, (isAccent ? 26 : 34) * c.u),
      anchor: design.align === "center" ? "middle" : "start",
      x: centerX,
    });
  });

  // ── Rule (editorial / luxury / minimalist) ─────────────────────────────────
  let ruleLayer = "";
  if (design.blocks.rule) {
    const r = design.blocks.rule;
    const ruleP = windowed(p, 0.3, 0.62);
    if (ruleP > 0.001) {
      ruleLayer = `<rect x="${r.x.toFixed(2)}" y="${r.y.toFixed(2)}" width="${(r.w * ruleP).toFixed(2)}" height="${r.h}" rx="${r.h / 2}" fill="${pal.accent}" opacity="${(0.95 * Math.min(1, ruleP * 1.4)).toFixed(3)}"/>`;
    }
  }

  // ── CTA ────────────────────────────────────────────────────────────────────
  let ctaLayer = "";
  if (ctaP > 0.001) {
    const { box, text, shape, radius } = design.blocks.cta;
    const scale = 0.94 + 0.06 * ctaP;
    const w = box.w * scale;
    const h = box.h * scale;
    const x = box.x + (box.w - w) / 2;
    const y = box.y + (box.h - h) / 2 + rise(ctaP, 16 * c.u);
    const pillFill = shape === "band" ? "none" : design.style === "vibrant" ? "#ffffff" : "url(#accentGrad)";
    ctaLayer = `
      <g opacity="${ctaP.toFixed(3)}">
        <rect x="${x.toFixed(2)}" y="${y.toFixed(2)}" width="${w.toFixed(2)}" height="${h.toFixed(2)}" rx="${radius}" fill="${pillFill}"/>
        ${shape === "band" ? `<rect x="${x.toFixed(2)}" y="${(y + h - 3 * c.u).toFixed(2)}" width="${(w * ctaP).toFixed(2)}" height="${(3 * c.u).toFixed(1)}" fill="${pal.accent}"/>` : ""}
        <text x="${(x + w / 2).toFixed(2)}" y="${(y + h / 2 + text.fontSize * 0.35).toFixed(2)}" font-family="${text.font}" font-size="${text.fontSize}" font-weight="${text.weight}" letter-spacing="${(text.letterSpacing * text.fontSize).toFixed(2)}" fill="${text.fill}" text-anchor="middle">${escapeXml(text.text)}</text>
      </g>`;
  }

  // ── Website ────────────────────────────────────────────────────────────────
  let websiteLayer = "";
  if (design.blocks.website && webP > 0.001) {
    const block = design.blocks.website;
    websiteLayer = textEl(block, {
      opacity: webP,
      dy: rise(webP, 14 * c.u),
      anchor: design.align === "center" ? "middle" : "start",
      x: design.align === "center" ? block.x + block.w / 2 : block.x,
    });
  }

  // ── Light sweep across the finished frame ──────────────────────────────────
  const sweepX = -0.4 * W + sweepP * 1.8 * W;
  const sweep = `<g opacity="${(design.style === "minimalist" || design.style === "editorial" ? 0.5 : 1) * Math.min(1, sweepP * 3)}" clip-path="url(#frame)">
      <rect x="${sweepX.toFixed(0)}" y="${(-0.3 * H).toFixed(0)}" width="${(0.35 * W).toFixed(0)}" height="${(1.6 * H).toFixed(0)}" fill="url(#sweepGrad)" transform="rotate(14 ${(W / 2).toFixed(0)} ${(H / 2).toFixed(0)})"/>
    </g>`;


  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  ${defsBase(c)}
  ${scene.background}
  ${scene.decor}
  ${logoLayer}
  ${brandLayer}
  ${headlineLayer}
  ${ruleLayer}
  ${ctaLayer}
  ${websiteLayer}
  ${sweep}
</svg>`;
}

/** Rasterise one frame of the card. */
export async function renderDesignFrame(
  design: EndCardDesign,
  progress: number,
  opts: RenderFrameOptions = {},
): Promise<Buffer> {
  const svg = designSvg(design, progress, opts);
  const base = await sharp(Buffer.from(svg, "utf8")).png({ compressionLevel: 1 }).toBuffer();
  const box = design.blocks.logo;
  if (!box || !opts.logoLayer) return base;

  const p = Math.max(0, Math.min(1, opts.animate === false ? 1 : progress));
  const cardDur = Number.isFinite(opts.durationSec) && (opts.durationSec as number) > 0
    ? (opts.durationSec as number)
    : DEFAULT_CARD_SECONDS;
  const logoP = windowed(p, ...motionWindow("logo", cardDur));
  if (logoP <= 0.001) return base;
  const unit = Math.min(design.dims.width, design.dims.height) / 1000;
  const layer = opts.logoLayer;
  const left = Math.round(box.x + (box.w - layer.width) / 2);
  const top = Math.round(box.y + (box.h - layer.height) / 2 + (1 - logoP) * 14 * unit);
  try {
    return await sharp(base)
      .composite([{ input: await sharp(fadeLogoLayer(layer, logoP), { raw: { width: layer.width, height: layer.height, channels: 4 } }).png().toBuffer(), left, top }])
      .png({ compressionLevel: 1 })
      .toBuffer();
  } catch {
    return base;
  }
}

/** The settled frame - used for previews and for the static fallback. */
export async function renderDesignStill(design: EndCardDesign, opts: RenderFrameOptions = {}): Promise<Buffer> {
  return renderDesignFrame(design, 1, { ...opts, animate: false });
}

/** A mid-animation frame: what the card looks like as it settles. */
export async function renderDesignPoster(design: EndCardDesign, opts: RenderFrameOptions = {}): Promise<Buffer> {
  return renderDesignFrame(design, 0.86, { ...opts, animate: true });
}

export const __testing = { hashString, windowed, easeOutCubic, paletteForStyle, parseHex, toHex, contrastRatio, motionWindow, MOTION };
