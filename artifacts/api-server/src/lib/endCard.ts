/**
 * Automatic Branded End Card - Commercial Video Studio.
 *
 * Every assembled commercial concludes with a designed, client-specific end
 * card built from the project's EXISTING business intelligence and branding:
 *   logo (project logo, or a brand monogram tile when no logo exists)
 *   brand name
 *   headline  (unique value proposition / positioning / summary)
 *   CTA       (derived from the analysis, e.g. booking / shop / subscribe intent)
 *   website   (project website, verified as a real URL - never invented)
 *
 * Copy is rendered into a rasterised SVG (sharp) so the text is BAKED into the
 * video pixels and appears in every download, for every provider, plan,
 * duration and orientation. Layout is computed, not hand-placed: type sizes
 * scale off the short edge, text wraps, fonts shrink until everything fits,
 * and blocks are stacked sequentially so nothing can overlap or be clipped.
 *
 * Customers can override headline / CTA / website, change the duration, preview
 * the card, or switch it off entirely.
 */

import sharp from "sharp";
import { db } from "@workspace/db";
import { businessAnalysisTable, projectsTable } from "@workspace/db";
import { desc, eq } from "drizzle-orm";

// ── Options (persisted inside assembly options jsonb) ────────────────────────

export interface EndCardOptions {
  /** Default true - every commercial gets an end card unless explicitly disabled. */
  enabled?: boolean;
  /** Optional override; otherwise derived from business intelligence. */
  headline?: string | null;
  /** Optional override; otherwise derived from business intelligence. */
  cta?: string | null;
  /** Optional override; otherwise the project's verified website. */
  website?: string | null;
  /** Card length in seconds (default 3, clamped 1.5 - 6). */
  durationSec?: number;
}

export interface NormalizedEndCardOptions {
  enabled: boolean;
  headline: string | null;
  cta: string | null;
  website: string | null;
  durationSec: number;
}

export const END_CARD_DEFAULT_DURATION = 3;
export const END_CARD_MIN_DURATION = 1.5;
export const END_CARD_MAX_DURATION = 6;
/** Crossfade from the last scene into the card (seconds). */
export const END_CARD_FADE_SEC = 0.6;

export function clampEndCardDuration(v: unknown): number {
  const n = typeof v === "number" && Number.isFinite(v) ? v : END_CARD_DEFAULT_DURATION;
  return Math.min(END_CARD_MAX_DURATION, Math.max(END_CARD_MIN_DURATION, Math.round(n * 2) / 2));
}

export function normalizeEndCardOptions(raw: unknown): NormalizedEndCardOptions {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const str = (v: unknown): string | null => {
    if (typeof v !== "string") return null;
    const t = v.replace(/\s+/g, " ").trim();
    return t ? t.slice(0, 160) : null;
  };
  return {
    // Default ON: a commercial must never end on a blank/abrupt frame.
    enabled: r.enabled !== false,
    headline: str(r.headline),
    cta: str(r.cta),
    website: str(r.website),
    durationSec: clampEndCardDuration(r.durationSec),
  };
}

/**
 * Merge the studio's end card choices into a video's stored cinematic plan.
 * Every other blueprint field (shots, branding, logo placement) is preserved,
 * because the render worker reads its whole configuration from this JSON.
 * Returns the serialised plan ready to persist on the video row.
 */
export function mergeEndCardIntoPlan(existingPlan: string | null | undefined, rawOptions: unknown): string {
  let plan: Record<string, unknown> = {};
  if (existingPlan) {
    try {
      const parsed: unknown = JSON.parse(existingPlan);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        plan = parsed as Record<string, unknown>;
      }
    } catch {
      // Malformed plan: start clean rather than dropping the end card choice.
    }
  }
  return JSON.stringify({ ...plan, endCard: normalizeEndCardOptions(rawOptions) });
}

// ── Colour helpers (contrast-safe palette) ───────────────────────────────────

function parseHex(input: string | null | undefined): { r: number; g: number; b: number } | null {
  if (!input) return null;
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(input.trim());
  if (!m) return null;
  let h = m[1]!;
  if (h.length === 3) h = h.split("").map((c) => c + c).join("");
  return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16) };
}

function toHex({ r, g, b }: { r: number; g: number; b: number }): string {
  const c = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
  return `#${c(r)}${c(g)}${c(b)}`;
}

function channel(n: number): number {
  const s = n / 255;
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

export function relativeLuminance(hex: string): number {
  const c = parseHex(hex) ?? { r: 0, g: 0, b: 0 };
  return 0.2126 * channel(c.r) + 0.7152 * channel(c.g) + 0.0722 * channel(c.b);
}

export function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

/** Black or white, whichever reads better on the given background. */
export function pickTextColor(bgHex: string): string {
  return contrastRatio(bgHex, "#ffffff") >= contrastRatio(bgHex, "#0b1220") ? "#ffffff" : "#0b1220";
}

function mix(hex: string, target: string, amount: number): string {
  const a = parseHex(hex) ?? { r: 11, g: 18, b: 32 };
  const b = parseHex(target) ?? { r: 0, g: 0, b: 0 };
  return toHex({
    r: a.r + (b.r - a.r) * amount,
    g: a.g + (b.g - a.g) * amount,
    b: a.b + (b.b - a.b) * amount,
  });
}

// ── Content derivation ───────────────────────────────────────────────────────

export interface EndCardDerivationInput {
  projectName?: string | null;
  brandingCompanyName?: string | null;
  websiteUrl?: string | null;
  brandingWebsite?: string | null;
  sourceUrl?: string | null;
  logoSignedUrl?: string | null;
  accentColor?: string | null;
  secondaryColor?: string | null;
  uniqueValueProposition?: string | null;
  brandPositioning?: string | null;
  businessSummary?: string | null;
  industry?: string | null;
  purchaseTriggers?: string | null;
  phone?: string | null;
}

export interface EndCardPalette {
  bg: string;
  bgAlt: string;
  accent: string;
  onAccent: string;
  text: string;
  muted: string;
}

export interface EndCardContent {
  brandName: string;
  headline: string;
  cta: string;
  website: string;
  phone: string | null;
  logoSignedUrl: string | null;
  palette: EndCardPalette;
  /** Which fields the customer explicitly overrode (vs derived). */
  overridden: { headline: boolean; cta: boolean; website: boolean };
}

const DEFAULT_ACCENT = "#d4a24a";
const DEFAULT_BG = "#0b1220";

function tidySentence(raw: string | null | undefined): string {
  if (!raw) return "";
  let t = raw.replace(/\s+/g, " ").trim();
  t = t.replace(/^[-**\s]+/, "");
  // First sentence only - a headline is not a paragraph.
  const m = /^(.{1,150}?[.!?])(\s|$)/.exec(t);
  if (m) t = m[1]!;
  return t.replace(/[.!?]+$/, "").trim();
}

/** Strip dangling connectors and close any parenthesis the cut left open. */
function tidyTail(text: string): string {
  let t = text.replace(/[,;:.\-\u2013\u2014\s]+$/, "").trim();
  const opens = (t.match(/\(/g) ?? []).length;
  const closes = (t.match(/\)/g) ?? []).length;
  if (opens > closes) {
    const idx = t.lastIndexOf("(");
    if (idx > 0) t = t.slice(0, idx).replace(/[,;:.\-\u2013\u2014\s]+$/, "").trim();
  }
  return t;
}

function truncateAtWord(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const cut = text.slice(0, maxChars);
  const lastSpace = cut.lastIndexOf(" ");
  let t = lastSpace > maxChars * 0.5 ? cut.slice(0, lastSpace) : cut;
  // A headline should end at a clause boundary, not mid-phrase.
  const clause = Math.max(
    t.lastIndexOf(","),
    t.lastIndexOf(";"),
    t.lastIndexOf(" - "),
    t.lastIndexOf(" \u2013 "),
    t.lastIndexOf(" \u2014 "),
  );
  if (clause > maxChars * 0.55) t = t.slice(0, clause);
  return tidyTail(t);
}

export function deriveHeadline(input: EndCardDerivationInput, override?: string | null): string {
  if (override && override.trim()) return truncateAtWord(tidySentence(override), 110);
  const candidates = [
    tidySentence(input.uniqueValueProposition),
    tidySentence(input.brandPositioning),
    tidySentence(input.businessSummary),
  ].filter((s) => s.length >= 8);

  let headline = candidates[0] ?? "";
  if (!headline) {
    const brand = (input.brandingCompanyName || input.projectName || "").trim();
    headline = input.industry ? `${brand} - ${input.industry}`.trim() : brand;
  }
  if (!headline) headline = "Thank you for watching";
  return truncateAtWord(headline, 110);
}

export function deriveCta(input: EndCardDerivationInput, override?: string | null): string {
  if (override && override.trim()) return truncateAtWord(override.replace(/\s+/g, " ").trim(), 40);
  const haystack = [input.purchaseTriggers, input.businessSummary, input.industry, input.uniqueValueProposition]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  const rules: Array<[RegExp, string]> = [
    [/\b(book|booking|appointment|reservation|schedule|consultation|clinic|dental)\b/, "Book now"],
    [/\b(shop|store|buy|order|checkout|e-?commerce|product)\b/, "Shop now"],
    [/\b(subscribe|subscription|membership|plan)\b/, "Subscribe today"],
    [/\b(quote|estimate|pricing)\b/, "Get a quote"],
    [/\b(download|install|app)\b/, "Download the app"],
    [/\b(course|enrol|enroll|class|learning|school|tutor|exam)\b/, "Start learning"],
    [/\b(contact|call|enquir|inquir)\b/, "Contact us"],
  ];
  for (const [re, label] of rules) if (re.test(haystack)) return label;
  return "Get started today";
}

export function deriveWebsite(input: EndCardDerivationInput, override?: string | null): string {
  const clean = (raw: string | null | undefined): string => {
    if (!raw) return "";
    let t = raw.trim();
    // A real URL or bare domain only - "instagram.com/x" is a source, not a site.
    t = t.replace(/^https?:\/\//i, "").replace(/^www\./i, "").replace(/\/+$/, "");
    if (!/^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}(\/.*)?$/i.test(t)) return "";
    return t;
  };
  const candidates = [override, input.websiteUrl, input.brandingWebsite];
  for (const c of candidates) {
    const w = clean(c);
    if (w) return w;
  }
  return "";
}

export function derivePalette(input: EndCardDerivationInput): EndCardPalette {
  const accentRaw = parseHex(input.accentColor) ? (input.accentColor as string).trim() : DEFAULT_ACCENT;
  const accent = accentRaw.startsWith("#") ? accentRaw : `#${accentRaw}`;
  const secondary = parseHex(input.secondaryColor)
    ? ((input.secondaryColor as string).trim().startsWith("#")
        ? (input.secondaryColor as string).trim()
        : `#${(input.secondaryColor as string).trim()}`)
    : null;

  // Deep background tinted by the brand's secondary/accent so every business
  // gets its own identity, while text contrast stays guaranteed.
  const tint = secondary ?? accent;
  let bg = mix(DEFAULT_BG, tint, 0.1);
  let bgAlt = mix(DEFAULT_BG, tint, 0.28);
  // If the brand tint is very light the gradient would wash out; darken it.
  if (relativeLuminance(bgAlt) > 0.22) {
    bg = mix(DEFAULT_BG, "#000000", 0.2);
    bgAlt = mix(bg, tint, 0.12);
  }
  const text = pickTextColor(bgAlt);
  const muted = mix(text, bgAlt, 0.35);
  const onAccent = pickTextColor(accent);
  return { bg, bgAlt, accent, onAccent, text, muted };
}

const LOOKS_LIKE_DOMAIN = /^(https?:\/\/)?(www\.)?[a-z0-9-]+(\.[a-z0-9-]+)+(\/\S*)?$/i;

function titleCaseIfShouting(word: string): string {
  if (word.length < 3) return word;
  if (word !== word.toUpperCase()) return word;
  return word.charAt(0) + word.slice(1).toLowerCase();
}

/**
 * The customer's business name, from what GrowthForge already knows.
 * Prefers the explicit branding company name, then the name the business
 * analysis itself uses ("QUANTIVARIAN is a ..."), then a project name that is
 * not a bare URL, then the domain label behind the website. Never the raw
 * "https://www.example.com" string.
 */
export function deriveBrandName(input: EndCardDerivationInput): string {
  const explicit = (input.brandingCompanyName ?? "").trim();
  if (explicit) return explicit;

  const summary = (input.businessSummary ?? "").replace(/\s+/g, " ").trim();
  if (summary) {
    const m = /^([A-Za-z][A-Za-z0-9&'.-]*(?:\s+[A-Z][A-Za-z0-9&'.-]*){0,3})\s+(?:is|are|provides|offers|specialises|specializes|delivers)\b/.exec(summary);
    if (m && m[1]!.length <= 42) return titleCaseIfShouting(m[1]!);
  }

  const project = (input.projectName ?? "").trim();
  if (project && !LOOKS_LIKE_DOMAIN.test(project)) return project;

  const site = (input.websiteUrl ?? input.brandingWebsite ?? "").trim();
  if (site) {
    const host = site.replace(/^https?:\/\//i, "").replace(/^www\./i, "").split("/")[0] ?? "";
    const labels = host.split(".").filter(Boolean);
    // Second-level label of a bare domain (e.g. "example" in example.co.uk),
    // falling back to whatever label exists.
    const label = labels.length >= 2 ? labels[labels.length - 2]! : labels[0];
    if (label && label.length >= 2) {
      const cleaned = label.replace(/[-_]+/g, " ").trim();
      if (cleaned) return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
    }
  }
  return project || "Your brand";
}

export function deriveEndCardContent(
  input: EndCardDerivationInput,
  options: NormalizedEndCardOptions,
): EndCardContent {
  const brandName = deriveBrandName(input);
  return {
    brandName: truncateAtWord(brandName, 42),
    headline: deriveHeadline(input, options.headline),
    cta: deriveCta(input, options.cta),
    website: deriveWebsite(input, options.website),
    phone: input.phone?.trim() || null,
    logoSignedUrl: input.logoSignedUrl ?? null,
    palette: derivePalette(input),
    overridden: {
      headline: Boolean(options.headline),
      cta: Boolean(options.cta),
      website: Boolean(options.website),
    },
  };
}

// ── Layout (deterministic, overlap-proof) ────────────────────────────────────

export interface EndCardBlock {
  kind: "brand" | "headline" | "rule" | "cta" | "website";
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface EndCardLayout {
  width: number;
  height: number;
  logoBox: { x: number; y: number; width: number; height: number } | null;
  monogramBox: { x: number; y: number; width: number; height: number } | null;
  headlineLines: string[];
  headlineFontSize: number;
  brandFontSize: number;
  ctaFontSize: number;
  websiteFontSize: number;
  blocks: EndCardBlock[];
  svg: string;
}

/** Approximate advance width for a bold sans-serif at a given size. */
function estimateTextWidth(text: string, fontSize: number, bold = false): number {
  return text.length * fontSize * (bold ? 0.58 : 0.53);
}

/** Greedy word wrap at an estimated advance width - never drops a word. */
function wrapLines(text: string, fontSize: number, maxWidth: number, bold: boolean): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (estimateTextWidth(candidate, fontSize, bold) <= maxWidth || !current) {
      current = candidate;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines;
}

function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

export function buildEndCardLayout(
  content: EndCardContent,
  dims: { width: number; height: number },
  hasLogo: boolean,
): EndCardLayout {
  const { width, height } = dims;
  const U = Math.min(width, height);
  const padX = Math.round(U * 0.09);
  const contentWidth = width - padX * 2;
  const { palette } = content;

  // Base type scale off the short edge; shrunk below if the copy is long.
  let scale = 1;
  const brandBase = Math.round(U * 0.05);
  const headlineBase = Math.round(U * 0.056);
  const ctaBase = Math.round(U * 0.03);
  const websiteBase = Math.round(U * 0.027);
  const logoSizeBase = Math.round(U * (hasLogo ? 0.16 : 0.115));

  type Box = { x: number; y: number; width: number; height: number };
  interface Metrics {
    totalH: number;
    headlineLines: string[];
    headlineFontSize: number;
    brandFontSize: number;
    ctaFontSize: number;
    websiteFontSize: number;
    logoBox: Box | null;
    monogramBox: Box | null;
    blocks: EndCardBlock[];
  }

  const measure = (k: number): Metrics => {
    let headlineFontSize = Math.round(headlineBase * k);
    const brandFontSize = Math.round(brandBase * k);
    const ctaFontSize = Math.round(ctaBase * k);
    const websiteFontSize = Math.round(websiteBase * k);
    const logoTile = Math.round(logoSizeBase * k);
    const gap = Math.round(U * 0.04 * Math.max(0.75, k));
    // Shrink the headline so it fits three lines intact (never a mid-sentence
    // cut) before falling back to an ellipsis on truly extreme copy.
    let headlineLines = wrapLines(content.headline, headlineFontSize, contentWidth, true);
    const minHeadlineFont = Math.max(16, Math.round(headlineBase * k * 0.55));
    for (let gi = 0; gi < 20 && headlineLines.length > 3 && headlineFontSize > minHeadlineFont; gi++) {
      headlineFontSize = Math.round(headlineFontSize * 0.94);
      headlineLines = wrapLines(content.headline, headlineFontSize, contentWidth, true);
    }
    if (headlineLines.length > 3) {
      headlineLines = headlineLines.slice(0, 3);
      headlineLines[2] = `${headlineLines[2]!.replace(/[,;:.\-\s]+$/, "")}...`;
    }

    const brandH = Math.round(brandFontSize * 1.25);
    const headlineH = Math.round(headlineFontSize * 1.18) * headlineLines.length;
    const ruleH = Math.max(3, Math.round(U * 0.006));
    const ctaH = Math.round(ctaFontSize * 2.1);
    const ctaW = Math.min(
      contentWidth,
      Math.round(estimateTextWidth(content.cta, ctaFontSize, true) + ctaFontSize * 2.2),
    );
    const websiteH = content.website ? Math.round(websiteFontSize * 1.3) : 0;

    const totalH =
      logoTile + gap + brandH + gap + headlineH + gap + ruleH + gap + ctaH + (websiteH ? gap + websiteH : 0);
    let y = Math.round((height - totalH) / 2);

    const tile: Box = { x: Math.round((width - logoTile) / 2), y, width: logoTile, height: logoTile };
    y += logoTile + gap;

    const blocks: EndCardBlock[] = [];
    blocks.push({ kind: "brand", x: padX, y, width: contentWidth, height: brandH });
    y += brandH + gap;

    blocks.push({ kind: "headline", x: padX, y, width: contentWidth, height: headlineH });
    y += headlineH + gap;

    blocks.push({ kind: "rule", x: Math.round(width / 2 - U * 0.035), y, width: Math.round(U * 0.07), height: ruleH });
    y += ruleH + gap;

    blocks.push({ kind: "cta", x: Math.round((width - ctaW) / 2), y, width: ctaW, height: ctaH });
    y += ctaH;

    if (websiteH) {
      y += gap;
      blocks.push({ kind: "website", x: padX, y, width: contentWidth, height: websiteH });
      y += websiteH;
    }

    return {
      totalH,
      headlineLines,
      headlineFontSize,
      brandFontSize,
      ctaFontSize,
      websiteFontSize,
      logoBox: hasLogo ? tile : null,
      monogramBox: hasLogo ? null : tile,
      blocks,
    };
  };

  let m = measure(scale);
  // Shrink type until the whole stack fits inside the safe area (max 8 passes).
  for (let i = 0; i < 8 && m.totalH > height * 0.82; i++) {
    scale *= 0.92;
    m = measure(scale);
  }

  const logoBox = m.logoBox;
  const monogramBox = m.monogramBox;
  const blocks = m.blocks;
  const headlineLines = m.headlineLines;
  const headlineFontSize = m.headlineFontSize;
  const brandFontSize = m.brandFontSize;
  const ctaFontSize = m.ctaFontSize;
  const websiteFontSize = m.websiteFontSize;

  const [brandBlock, headlineBlock, ruleBlock, ctaBlock, websiteBlock] = (() => {
    const byKind = (k: EndCardBlock["kind"]) => blocks.find((b) => b.kind === k)!;
    return [byKind("brand"), byKind("headline"), byKind("rule"), byKind("cta"), byKind("website")] as const;
  })();

  // ── SVG ────────────────────────────────────────────────────────────────────
  const FONT = "'DejaVu Sans', 'Liberation Sans', Arial, sans-serif";
  const parts: string[] = [];
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`);
  parts.push(
    `<defs>` +
      `<linearGradient id="ecbg" x1="0" y1="0" x2="1" y2="1">` +
      `<stop offset="0" stop-color="${palette.bg}"/><stop offset="1" stop-color="${palette.bgAlt}"/>` +
      `</linearGradient>` +
      `<radialGradient id="ecglow" cx="0.5" cy="0.5" r="0.6">` +
      `<stop offset="0" stop-color="${palette.accent}" stop-opacity="0.28"/>` +
      `<stop offset="1" stop-color="${palette.accent}" stop-opacity="0"/>` +
      `</radialGradient>` +
      `</defs>`,
  );
  // Background + soft brand glow (top-left) + accent hairline frame
  parts.push(`<rect width="${width}" height="${height}" fill="url(#ecbg)"/>`);
  parts.push(`<circle cx="${Math.round(width * 0.16)}" cy="${Math.round(height * 0.14)}" r="${Math.round(U * 0.72)}" fill="url(#ecglow)"/>`);
  parts.push(`<circle cx="${Math.round(width * 0.86)}" cy="${Math.round(height * 0.9)}" r="${Math.round(U * 0.6)}" fill="url(#ecglow)"/>`);
  parts.push(`<rect x="0" y="${height - Math.max(4, Math.round(U * 0.012))}" width="${width}" height="${Math.max(4, Math.round(U * 0.012))}" fill="${palette.accent}"/>`);

  // Brand mark tile (logo is composited on top of this box later when present;
  // otherwise a monogram tile is drawn so the card is never missing its brand).
  const tile = logoBox ?? monogramBox;
  if (tile) {
    if (hasLogo) {
      // Subtle plate behind the real logo so a dark/transparent logo stays legible.
      parts.push(
        `<rect x="${tile.x - Math.round(U * 0.012)}" y="${tile.y - Math.round(U * 0.012)}" width="${tile.width + Math.round(U * 0.024)}" height="${tile.height + Math.round(U * 0.024)}" rx="${Math.round(U * 0.022)}" fill="#ffffff" fill-opacity="0.90"/>`,
      );
    } else {
      parts.push(`<rect x="${tile.x}" y="${tile.y}" width="${tile.width}" height="${tile.height}" rx="${Math.round(tile.width * 0.22)}" fill="${palette.accent}"/>`);
      const initials = content.brandName
        .split(/[\s\-.]+/)
        .filter(Boolean)
        .slice(0, 2)
        .map((w) => w[0]!.toUpperCase())
        .join("");
      const monoSize = Math.round(tile.width * 0.42);
      parts.push(
        `<text x="${tile.x + tile.width / 2}" y="${tile.y + tile.height / 2 + monoSize * 0.35}" font-family="${FONT}" font-size="${monoSize}" font-weight="700" fill="${palette.onAccent}" text-anchor="middle">${escapeXml(initials || content.brandName.slice(0, 1).toUpperCase())}</text>`,
      );
    }
  }

  // Brand name
  parts.push(
    `<text x="${width / 2}" y="${brandBlock.y + brandFontSize}" font-family="${FONT}" font-size="${brandFontSize}" font-weight="700" letter-spacing="${(brandFontSize * 0.08).toFixed(2)}" fill="${palette.text}" text-anchor="middle">${escapeXml(content.brandName.toUpperCase())}</text>`,
  );

  // Headline lines
  headlineLines.forEach((line, i) => {
    parts.push(
      `<text x="${width / 2}" y="${headlineBlock.y + headlineFontSize * (i + 1) * 1.16}" font-family="${FONT}" font-size="${headlineFontSize}" font-weight="700" fill="${palette.text}" text-anchor="middle">${escapeXml(line)}</text>`,
    );
  });

  // Accent rule
  parts.push(`<rect x="${ruleBlock.x}" y="${ruleBlock.y}" width="${ruleBlock.width}" height="${ruleBlock.height}" rx="${ruleBlock.height / 2}" fill="${palette.accent}"/>`);

  // CTA pill
  parts.push(
    `<rect x="${ctaBlock.x}" y="${ctaBlock.y}" width="${ctaBlock.width}" height="${ctaBlock.height}" rx="${ctaBlock.height / 2}" fill="${palette.accent}"/>` +
      `<text x="${ctaBlock.x + ctaBlock.width / 2}" y="${ctaBlock.y + ctaBlock.height / 2 + ctaFontSize * 0.36}" font-family="${FONT}" font-size="${ctaFontSize}" font-weight="700" fill="${palette.onAccent}" text-anchor="middle">${escapeXml(content.cta)}</text>`,
  );

  // Website (verified URL only) + optional phone
  if (websiteBlock) {
    const line = content.phone ? `${content.website}  ·  ${content.phone}` : content.website;
    parts.push(
      `<text x="${width / 2}" y="${websiteBlock.y + websiteFontSize}" font-family="${FONT}" font-size="${websiteFontSize}" font-weight="400" fill="${palette.muted}" text-anchor="middle">${escapeXml(line)}</text>`,
    );
  }

  parts.push(`</svg>`);

  return {
    width,
    height,
    logoBox,
    monogramBox,
    headlineLines,
    headlineFontSize,
    brandFontSize,
    ctaFontSize,
    websiteFontSize,
    blocks,
    svg: parts.join(""),
  };
}

/** True when no two layout blocks intersect (overlap guard). */
export function layoutHasOverlap(blocks: EndCardBlock[]): boolean {
  for (let i = 0; i < blocks.length; i++) {
    for (let j = i + 1; j < blocks.length; j++) {
      const a = blocks[i]!;
      const b = blocks[j]!;
      const overlapX = a.x < b.x + b.width && b.x < a.x + a.width;
      const overlapY = a.y < b.y + b.height && b.y < a.y + a.height;
      if (overlapX && overlapY) return true;
    }
  }
  return false;
}

// ── Rasterisation ────────────────────────────────────────────────────────────

export async function renderEndCardPng(
  content: EndCardContent,
  dims: { width: number; height: number },
  logoBuffer: Buffer | null,
): Promise<{ png: Buffer; layout: EndCardLayout }> {
  const layout = buildEndCardLayout(content, dims, Boolean(logoBuffer));
  let img = sharp(Buffer.from(layout.svg)).png();
  if (logoBuffer && layout.logoBox) {
    try {
      const box = layout.logoBox;
      // -2 keeps aspect; inside the tile the logo is "contained" and centred.
      const fitted = await sharp(logoBuffer)
        .rotate()
        .resize({ width: box.width, height: box.height, fit: "inside" })
        .png()
        .toBuffer();
      const meta = await sharp(fitted).metadata();
      const left = box.x + Math.round((box.width - (meta.width ?? box.width)) / 2);
      const top = box.y + Math.round((box.height - (meta.height ?? box.height)) / 2);
      const composed = await sharp(await img.toBuffer())
        .composite([{ input: fitted, left, top }])
        .png()
        .toBuffer();
      return { png: composed, layout };
    } catch {
      // A broken logo must never produce a blank ending - fall back to the SVG
      // (brand name, headline, CTA and website all still render).
    }
  }
  return { png: await img.toBuffer(), layout };
}

/** Downloads the (signed) logo; returns null when it cannot be fetched. */
export async function fetchLogoBuffer(url: string | null | undefined): Promise<Buffer | null> {
  if (!url || !/^https?:\/\//i.test(url)) return null;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000), redirect: "follow" });
    if (!res.ok) return null;
    const len = Number(res.headers.get("content-length") ?? "0");
    if (len > 8 * 1024 * 1024) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0 || buf.length > 8 * 1024 * 1024) return null;
    return buf;
  } catch {
    return null;
  }
}

// ── DB resolution ────────────────────────────────────────────────────────────

export async function resolveEndCardContent(
  projectId: number,
  options: NormalizedEndCardOptions,
  signedLogoUrl: string | null,
): Promise<EndCardContent> {
  const [project] = await db.select().from(projectsTable).where(eq(projectsTable.id, projectId));
  const [analysis] = await db
    .select()
    .from(businessAnalysisTable)
    .where(eq(businessAnalysisTable.projectId, projectId))
    .orderBy(desc(businessAnalysisTable.createdAt));

  return deriveEndCardContent(
    {
      projectName: project?.name,
      brandingCompanyName: project?.brandingCompanyName,
      websiteUrl: project?.websiteUrl,
      brandingWebsite: project?.brandingWebsite,
      logoSignedUrl: signedLogoUrl,
      accentColor: project?.brandingAccentColor,
      secondaryColor: project?.brandingSecondaryColor,
      phone: project?.brandingPhone,
      uniqueValueProposition: analysis?.uniqueValueProposition,
      brandPositioning: analysis?.brandPositioning,
      businessSummary: analysis?.businessSummary,
      industry: analysis?.industry ?? project?.industry,
      purchaseTriggers: analysis?.purchaseTriggers,
    },
    options,
  );
}
