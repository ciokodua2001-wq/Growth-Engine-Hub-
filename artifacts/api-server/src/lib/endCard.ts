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
import {
  parseHex,
  toHex,
  relativeLuminance,
  contrastRatio,
  pickTextColor,
  mix,
  normaliseHex,
  ensureContrast,
} from "./endCardColor.js";
import {
  deriveHeadlineLines,
  detectCtaIntent,
  localizedCta,
  detectSector,
  languageBase,
  isRtlLanguage,
  type Sector,
} from "./endCardCopy.js";
import {
  buildEndCardDesign,
  designSvg,
  prepareLogoLayer,
  renderDesignFrame,
  renderDesignStill,
  designHasOverlap,
  normalizeStyleChoice,
  END_CARD_STYLES,
  type EndCardDesign,
  type EndCardStyleChoice,
  type EndCardStyleId,
  type LogoLayer,
} from "./endCardDesign.js";

// Re-exported so routes can advertise the creative directions without
// reaching into the design module directly.
export { END_CARD_STYLES };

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
  /** Visual direction. "auto" (default) lets the engine choose per business. */
  style?: EndCardStyleChoice;
}

export interface NormalizedEndCardOptions {
  enabled: boolean;
  headline: string | null;
  cta: string | null;
  website: string | null;
  durationSec: number;
  /** Creative direction; "auto" picks per business. */
  style: EndCardStyleChoice;
  /** Independent logo size multiplier on the card (1 = default, larger). */
  logoScale: number;
}

export const END_CARD_DEFAULT_DURATION = 3;
export const END_CARD_MIN_DURATION = 1.5;
export const END_CARD_MAX_DURATION = 6;
export const END_CARD_LOGO_SCALE_MIN = 0.5;
export const END_CARD_LOGO_SCALE_MAX = 2.5;
export const END_CARD_LOGO_SCALE_DEFAULT = 1;
/** Crossfade from the last scene into the card (seconds). */
export const END_CARD_FADE_SEC = 0.6;

export function clampEndCardLogoScale(v: unknown): number {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return END_CARD_LOGO_SCALE_DEFAULT;
  return Math.min(END_CARD_LOGO_SCALE_MAX, Math.max(END_CARD_LOGO_SCALE_MIN, Math.round(n * 100) / 100));
}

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
    style: normalizeStyleChoice(r.style),
    logoScale: clampEndCardLogoScale(r.logoScale),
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

// ── Colour helpers ───────────────────────────────────────────────────────────
// The palette maths lives in endCardColor.ts so the design engine, the copy
// engine and this module all agree on what "readable" means.

export { relativeLuminance, contrastRatio, pickTextColor, mix, normaliseHex, ensureContrast };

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
  /** Language the commercial (and therefore the card) is delivered in. */
  language?: string | null;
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
  /** Single-string form (kept for logs / APIs); the card itself typesets the lines. */
  headline: string;
  /** Two-tone headline: a primary line plus an optional accent line. */
  headlineLines: { line1: string; line2: string | null };
  cta: string;
  website: string;
  phone: string | null;
  logoSignedUrl: string | null;
  palette: EndCardPalette;
  /** BCP-47-ish tag of the commercial's language (drives copy + numerals). */
  language: string;
  /** Vertical the business sits in (drives the visual direction). */
  sector: Sector;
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

export function deriveCta(
  input: EndCardDerivationInput,
  override?: string | null,
  language?: string | null,
): string {
  if (override && override.trim()) return truncateAtWord(override.replace(/\s+/g, " ").trim(), 40);
  // The same intent logic as before, but spoken in the commercial's language.
  return localizedCta(detectCtaIntent(input), language ?? input.language ?? "en");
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
  const language = languageBase(input.language ?? "en");
  const headlineLines = deriveHeadlineLines(input, options.headline);
  const headline = [headlineLines.line1, headlineLines.line2].filter(Boolean).join(" ");
  return {
    brandName: truncateAtWord(brandName, 42),
    headline,
    headlineLines: { line1: headlineLines.line1, line2: headlineLines.line2 },
    cta: deriveCta(input, options.cta, language),
    website: deriveWebsite(input, options.website),
    phone: input.phone?.trim() || null,
    logoSignedUrl: input.logoSignedUrl ?? null,
    palette: derivePalette(input),
    language,
    sector: detectSector(input),
    overridden: {
      headline: Boolean(options.headline),
      cta: Boolean(options.cta),
      website: Boolean(options.website),
    },
  };
}

// ── Layout + rasterisation (delegated to the design engine) ──────────────────

export interface EndCardBlock {
  kind: "logo" | "brand" | "headline" | "rule" | "cta" | "website";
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
  /** Resolved creative direction (after "auto" selection). */
  style: EndCardStyleId;
  styleLabel: string;
  design: EndCardDesign;
}

export interface EndCardRenderOptions {
  /** "16:9" | "9:16" | "1:1" | "4:5" - inferred from the pixel box when omitted. */
  aspectRatio?: string;
  /** The footage/blueprint visual style, used by "auto". */
  videoStyle?: string | null;
  /** Stable seed so the same video always gets the same direction. */
  seed?: string;
  style?: EndCardStyleChoice;
  language?: string | null;
  /** Force logo / monogram treatment (defaults to the content's logo URL). */
  hasLogo?: boolean;
  /** Independent end-card logo size multiplier (1 = the default, larger size). */
  logoScale?: number;
}

export function aspectRatioForDims(dims: { width: number; height: number }): string {
  const ratio = dims.width / dims.height;
  if (ratio > 1.2) return "16:9";
  if (ratio < 0.68) return "9:16";
  if (ratio < 0.92) return "4:5";
  return "1:1";
}

function designFor(
  content: EndCardContent,
  dims: { width: number; height: number },
  opts: EndCardRenderOptions = {},
): EndCardDesign {
  const aspectRatio = opts.aspectRatio ?? aspectRatioForDims(dims);
  const hasLogo = opts.hasLogo ?? Boolean(content.logoSignedUrl);
  return buildEndCardDesign({
    // The engine only needs to know *whether* a logo will be drawn; the pixels
    // are composited afterwards.
    content: { ...content, logoSignedUrl: hasLogo ? (content.logoSignedUrl ?? "logo:present") : null },
    headlineLines: content.headlineLines ?? { line1: content.headline, line2: null },
    dims,
    aspectRatio,
    styleChoice: opts.style ?? "auto",
    language: opts.language ?? content.language,
    sector: content.sector,
    brandAccent: content.palette.accent,
    videoStyle: opts.videoStyle ?? null,
    seed: opts.seed ?? `${content.brandName}:${content.headline}`,
    logoScale: clampEndCardLogoScale(opts.logoScale),
  });
}

function blocksOf(design: EndCardDesign): EndCardBlock[] {
  const blocks: EndCardBlock[] = [];
  if (design.blocks.logo) blocks.push({ kind: "logo", ...design.blocks.logo, width: design.blocks.logo.w, height: design.blocks.logo.h });
  if (design.blocks.monogram) blocks.push({ kind: "logo", ...design.blocks.monogram, width: design.blocks.monogram.w, height: design.blocks.monogram.h });
  if (design.blocks.brand) blocks.push({ kind: "brand", ...design.blocks.brand, width: design.blocks.brand.w, height: design.blocks.brand.h });
  for (const h of design.blocks.headline) blocks.push({ kind: "headline", ...h, width: h.w, height: h.h });
  if (design.blocks.rule) blocks.push({ kind: "rule", ...design.blocks.rule, width: design.blocks.rule.w, height: design.blocks.rule.h });
  blocks.push({ kind: "cta", ...design.blocks.cta.box, width: design.blocks.cta.box.w, height: design.blocks.cta.box.h });
  if (design.blocks.website) blocks.push({ kind: "website", ...design.blocks.website, width: design.blocks.website.w, height: design.blocks.website.h });
  return blocks;
}

export function buildEndCardLayout(
  content: EndCardContent,
  dims: { width: number; height: number },
  _hasLogo?: boolean,
  opts: EndCardRenderOptions = {},
): EndCardLayout {
  const design = designFor(content, dims, { ...opts, hasLogo: _hasLogo ?? opts.hasLogo });
  const svg = designSvg(design, 1, { animate: false });
  return {
    width: dims.width,
    height: dims.height,
    logoBox: design.blocks.logo ? { x: design.blocks.logo.x, y: design.blocks.logo.y, width: design.blocks.logo.w, height: design.blocks.logo.h } : null,
    monogramBox: design.blocks.monogram
      ? { x: design.blocks.monogram.x, y: design.blocks.monogram.y, width: design.blocks.monogram.w, height: design.blocks.monogram.h }
      : null,
    headlineLines: design.headlineLines,
    headlineFontSize: design.headlineFontSize,
    brandFontSize: design.brandFontSize,
    ctaFontSize: design.ctaFontSize,
    websiteFontSize: design.websiteFontSize,
    blocks: blocksOf(design),
    svg,
    style: design.style,
    styleLabel: END_CARD_STYLES.find((s2) => s2.id === design.style)?.label ?? design.style,
    design,
  };
}

export function layoutHasOverlap(blocks: EndCardBlock[]): boolean {
  for (let i = 0; i < blocks.length; i += 1) {
    for (let j = i + 1; j < blocks.length; j += 1) {
      const a = blocks[i]!;
      const b = blocks[j]!;
      const overlapX = a.x < b.x + b.width && b.x < a.x + a.width;
      const overlapY = a.y < b.y + b.height && b.y < a.y + a.height;
      if (overlapX && overlapY) return true;
    }
  }
  return false;
}

/**
 * Fit the customer's logo into the resolved logo box (proportions and alpha
 * preserved). Returns null when there is no usable logo.
 */
export async function prepareEndCardLogo(design: EndCardDesign, logoBuffer: Buffer | null): Promise<LogoLayer | null> {
  return prepareLogoLayer(logoBuffer, design.blocks.logo);
}

export interface EndCardRenderResult {
  png: Buffer;
  layout: EndCardLayout;
}

/** Rasterise the settled card (preview, stills, and providers that only take a picture). */
export async function renderEndCardPng(
  content: EndCardContent,
  dims: { width: number; height: number },
  logoBuffer: Buffer | null,
  opts: EndCardRenderOptions = {},
): Promise<EndCardRenderResult> {
  const design = designFor(content, dims, { ...opts, hasLogo: logoBuffer ? true : opts.hasLogo });
  const layer = await prepareEndCardLogo(design, logoBuffer);
  let png: Buffer;
  try {
    png = await renderDesignStill(design, { logoLayer: layer });
  } catch {
    // A broken logo must never produce a blank ending.
    png = await renderDesignStill(design, { logoLayer: null });
  }
  const layout = buildEndCardLayout(content, dims, Boolean(logoBuffer), opts);
  return { png, layout: { ...layout, design } };
}

/**
 * One animated frame of the card. `progress` runs 0 → 1 over the card's
 * on-screen lifetime; the caller streams these into FFmpeg.
 */
export async function renderEndCardFrame(
  design: EndCardDesign,
  progress: number,
  layer: LogoLayer | null,
  durationSec?: number,
): Promise<Buffer> {
  return renderDesignFrame(design, progress, { logoLayer: layer, animate: true, durationSec });
}

/** Resolve the design for a content + box, so videos can animate it. */
export function designEndCard(
  content: EndCardContent,
  dims: { width: number; height: number },
  hasLogo: boolean,
  opts: EndCardRenderOptions = {},
): EndCardDesign {
  return designFor(content, dims, { ...opts, hasLogo });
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
      language: (project as { outputLanguage?: string | null } | undefined)?.outputLanguage ?? "en",
    },
    options,
  );
}

/**
 * Everything the renderers need in one call: the copy, the resolved design and
 * the logo pixels. Keeps the preview, the assembled commercial and the
 * Grok/MiniMax append path pixel-identical for the same inputs.
 */
export async function resolveEndCardRender(args: {
  projectId: number;
  options: NormalizedEndCardOptions;
  signedLogoUrl: string | null;
  dims: { width: number; height: number };
  aspectRatio?: string;
  videoStyle?: string | null;
  seed?: string;
}): Promise<{
  content: EndCardContent;
  design: EndCardDesign;
  layout: EndCardLayout;
  logoBuffer: Buffer | null;
  logoLayer: LogoLayer | null;
}> {
  const content = await resolveEndCardContent(args.projectId, args.options, args.signedLogoUrl);
  const logoBuffer = args.signedLogoUrl ? await fetchLogoBuffer(args.signedLogoUrl) : null;
  const renderOpts: EndCardRenderOptions = {
    aspectRatio: args.aspectRatio,
    videoStyle: args.videoStyle ?? null,
    seed: args.seed ?? String(args.projectId),
    style: args.options.style,
    language: content.language,
    hasLogo: Boolean(args.signedLogoUrl),
    logoScale: args.options.logoScale,
  };
  const design = designEndCard(content, args.dims, Boolean(logoBuffer) || Boolean(args.signedLogoUrl), renderOpts);
  const layout = buildEndCardLayout(content, args.dims, Boolean(logoBuffer), renderOpts);
  return { content, design, layout, logoBuffer, logoLayer: await prepareEndCardLogo(design, logoBuffer) };
}
