import sharp from "sharp";
import type { Metadata as SharpMetadata } from "sharp";
import type { StudioBusinessContext, StudioCanvasSpec, StudioOrientation, ReservedRegion } from "./studioImagePrompt.js";
import { reservedRegionFor } from "./studioImagePrompt.js";

export class StudioCompositionError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "StudioCompositionError";
  }
}

// ── Text extraction ──────────────────────────────────────────────────────────

export interface StudioTextOverrides {
  businessName?: string;
  headline?: string;
  cta?: string;
  website?: string;
}

export interface StudioTextSpec {
  needsOverlay: boolean;
  businessName?: string;
  headline?: string;
  cta?: string;
  website?: string;
  extraLines: string[];
  logoRequested: boolean;
  logoUrl: string | null;
  /** Ordered list of exact required text values (used for verification). */
  requiredTexts: string[];
}

const TEXT_INTENT =
  /\b(typography|text|headline|heading|title|badge|logo|brand(?:ing|ed)?|call[\s-]to[\s-]action|cta|button|url|website|web\s+address|banner|advert(?:isement|ising)?|poster|infographic|graphic|slogan|tagline|wording|lettering|caption|sign|label|wordmark)\b|标题|文字|品牌|标志|徽标|海报|横幅|按钮|网址|网站|标签|广告|宣传|标语/i;

const CTA_INTENT = /\b(call[\s-]to[\s-]action|cta|button)\b/i;
const BRAND_INTENT = /\b(brand(?:ing|ed)?|logo|badge|business\s+name|brand\s+name)\b/i;
const WEBSITE_INTENT = /\b(url|website|web\s+address|domain|link)\b/i;
const LOGO_INTENT = /\blogo\b/i;

const CTA_WORDING =
  /\b(sign\s*up|signup|book|shop|learn\s+more|start|order|call|visit|try|get\s+started|join|subscribe|download|register|claim|buy|schedule|contact|discover|explore|apply|enroll|enrol|reserve|save|redeem|request|talk\s+to|reach\s+out|click|follow|watch)\b/i;

const URL_IN_QUOTES = /^(?:https?:\/\/)?(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}(?::\d+)?(?:\/[^\s]*)?$/i;
const BARE_URL = /\b(?:https?:\/\/[^\s"'""''<>]+|(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:com|ng|co|io|org|net|edu|gov|ai|app|dev|uk|ca|de|fr|za|gh|ke|info|biz|xyz|tech|online|store|shop|site|me|tv|us|au|in)(?:\/[^\s"'""''<>]*)?)\b/gi;

function cleanText(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

function stripTrailingPunctuation(url: string): string {
  return url.replace(/[.,;:!?)\]}>]+$/, "");
}

function collectUrls(text: string): string[] {
  const found: string[] = [];
  const push = (raw: string) => {
    const v = stripTrailingPunctuation(raw);
    if (v && !found.some((f) => f.toLowerCase() === v.toLowerCase())) found.push(v);
  };
  for (const m of text.matchAll(/https?:\/\/[^\s"'""''<>]+/gi)) push(m[0]);
  for (const m of text.matchAll(BARE_URL)) push(m[0]);
  return found;
}

interface QuotedEntry {
  value: string;
  index: number;
}
function collectQuoted(text: string): QuotedEntry[] {
  const out: QuotedEntry[] = [];
  const patterns = [/"([^"]{2,160})"/g, /"([^"]{2,160})"/g, /'([^']{2,160})'/g, /'([^']{2,160})'/g];
  for (const re of patterns) {
    for (const m of text.matchAll(re)) {
      const v = cleanText(m[1]);
      if (v && !out.some((o) => o.value === v)) out.push({ value: v, index: m.index ?? 0 });
    }
  }
  return out.sort((a, b) => a.index - b.index);
}

function hostOf(url: string): string {
  return url
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .split("/")[0]
    ?.split(":")[0] ?? "";
}

/**
 * Extracts the exact commercial text the customer explicitly requested, or the
 * authoritative business values to use when the customer asked for a text
 * element (brand, CTA, website) without supplying its wording. Explicit
 * strings are preserved verbatim - never re-cased, corrected or reformatted.
 */
export function extractStudioCommercialText(
  userPrompt: string | undefined,
  ctx: StudioBusinessContext | null,
  overrides: StudioTextOverrides = {},
): StudioTextSpec {
  const prompt = cleanText(userPrompt);
  const overrideBusiness = cleanText(overrides.businessName);
  const overrideHeadline = cleanText(overrides.headline);
  const overrideCta = cleanText(overrides.cta);
  const overrideWebsite = stripTrailingPunctuation(cleanText(overrides.website));
  const hasOverride = Boolean(overrideBusiness || overrideHeadline || overrideCta || overrideWebsite);

  const earlyUrls = collectUrls(prompt);
  const textIntent = TEXT_INTENT.test(prompt) || earlyUrls.length > 0;
  const logoRequested = LOGO_INTENT.test(prompt) || /\blogo\b/i.test(overrideHeadline);
  const businessNameIntent = BRAND_INTENT.test(prompt);
  const ctaIntent = CTA_INTENT.test(prompt);
  const websiteIntent = WEBSITE_INTENT.test(prompt);

  if (!textIntent && !hasOverride && !logoRequested) {
    return { needsOverlay: false, extraLines: [], logoRequested: false, logoUrl: null, requiredTexts: [] };
  }

  const projectName = cleanText(ctx?.project.name);
  const projectWebsite = stripTrailingPunctuation(cleanText(ctx?.project.websiteUrl));

  let businessName: string | undefined = overrideBusiness || undefined;
  let headline: string | undefined = overrideHeadline || undefined;
  let cta: string | undefined = overrideCta || undefined;
  let website: string | undefined = overrideWebsite || undefined;
  const extraLines: string[] = [];

  const promptUrls = collectUrls(prompt);
  const quoted = collectQuoted(prompt).map((q) => q.value);

  // Website: explicit override, then quoted URL, then a bare URL in the prompt,
  // preferring the project's own domain if the prompt mentions several.
  if (!website && quoted.length > 0) {
    const quotedUrl = quoted.find((q) => URL_IN_QUOTES.test(q));
    if (quotedUrl) website = quotedUrl;
  }
  if (!website && promptUrls.length > 0) {
    const projectHost = hostOf(projectWebsite);
    website = (projectHost && promptUrls.find((u) => hostOf(u) === projectHost)) || promptUrls[0];
  }
  if (!website && websiteIntent && projectWebsite) website = projectWebsite;

  // Classify quoted strings by value and by where they appear in the prompt
  // ("...button that says 'X'", "...badge reading 'X'", "Banner for 'X'").
  for (const entry of collectQuoted(prompt)) {
    const q = entry.value;
    if (website && q.toLowerCase() === website.toLowerCase()) continue;
    if (URL_IN_QUOTES.test(q)) {
      if (!website) website = q;
      continue;
    }
    const before = prompt.slice(Math.max(0, entry.index - 48), entry.index).toLowerCase();
    const recentBefore = before.slice(-28);
    const isCta =
      CTA_WORDING.test(q) ||
      /(button|cta|call[\s-]to[\s-]action|says|reads)\s*[:：]?\s*$/.test(recentBefore);
    const isProjectName = projectName && q.toLowerCase() === projectName.toLowerCase();
    const brandWord = businessNameIntent || /(brand|logo|badge|named|called|business\s+name|company)\b/.test(before);
    const prepositional = /(?:\bfor|\bby|\bwith)\s+(?:the\s+|a\s+)?$/.test(before.slice(-18));
    const looksLikeBrand = !isCta && (Boolean(isProjectName) || brandWord || prepositional);
    if (!cta && isCta) {
      cta = q;
      continue;
    }
    if (!businessName && looksLikeBrand) {
      businessName = q;
      continue;
    }
    if (!headline) {
      headline = q;
      continue;
    }
    if (!extraLines.some((e) => e.toLowerCase() === q.toLowerCase())) extraLines.push(q);
  }

  // Authoritative fallbacks - only when the customer asked for that element.
  if (!businessName && (businessNameIntent || logoRequested) && projectName) businessName = projectName;
  if (!cta && ctaIntent) cta = "Learn More";

  // Deduplicate across slots (no duplicate or contradictory critical text).
  const seen = new Set<string>();
  const dedupe = (v: string | undefined): string | undefined => {
    if (!v) return undefined;
    const key = v.toLowerCase();
    if (seen.has(key)) return undefined;
    seen.add(key);
    return v;
  };
  businessName = dedupe(businessName);
  headline = dedupe(headline);
  cta = dedupe(cta);
  website = dedupe(website);
  const dedupedExtras = extraLines.filter((e) => {
    const key = e.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  const requiredTexts = [businessName, headline, ...dedupedExtras, cta, website].filter((v): v is string => Boolean(v));
  const logoUrl = logoRequested ? cleanText(ctx?.project.logoUrl) || null : null;
  const needsOverlay = requiredTexts.length > 0 || Boolean(logoRequested && logoUrl);

  return {
    needsOverlay,
    businessName,
    headline,
    cta,
    website,
    extraLines: dedupedExtras,
    logoRequested,
    logoUrl,
    requiredTexts,
  };
}

// ── Deterministic layout ─────────────────────────────────────────────────────

export type StudioOverlayBoxKind = "logo" | "businessName" | "headline" | "extra" | "cta" | "website";

export interface StudioLayoutBox {
  kind: StudioOverlayBoxKind;
  text: string;
  lines: string[];
  x: number;
  y: number;
  width: number;
  height: number;
  fontSize: number;
}

export interface StudioLayout {
  canvas: { width: number; height: number };
  orientation: StudioOrientation;
  panel: StudioPanel;
  inner: { x: number; y: number; width: number; height: number };
  boxes: StudioLayoutBox[];
  accent: string;
}

export type StudioPanel = { x: number; y: number; width: number; height: number; region: ReservedRegion };

const PANEL_DARK = { r: 7, g: 13, b: 26 };
const TEXT_LIGHT = "#ffffff";
const CTA_ACCENT = "#00d4ff";
const CTA_TEXT = "#04121f";
const FONT_FAMILY = "DejaVu Sans, WenQuanYi Zen Hei, Droid Sans Fallback, Liberation Sans, sans-serif";

// Conservative advance-width factors (DejaVu Sans Bold), slightly overestimated
// so measured text fits inside its box without clipping.
function charFactor(ch: string): number {
  if (ch === " ") return 0.32;
  if ("WM".includes(ch)) return 0.98;
  if ("wm".includes(ch)) return 0.88;
  if (ch >= "A" && ch <= "Z") return 0.74;
  if (ch >= "0" && ch <= "9") return 0.66;
  if ("il.,:;'|!()[]-".includes(ch)) return 0.36;
  if (ch >= "a" && ch <= "z") return 0.60;
  return 1.0; // non-Latin / fullwidth / symbols: full em, safe upper bound
}

export function estimateTextWidth(text: string, fontSize: number): number {
  let sum = 0;
  for (const ch of text) sum += charFactor(ch);
  return sum * fontSize;
}

interface WrapPiece {
  text: string;
  noSpaceBefore: boolean;
}

function splitLongToken(token: string, fontSize: number, maxWidth: number): string[] {
  const chunks: string[] = [];
  let cur = "";
  for (const ch of token) {
    if (estimateTextWidth(cur + ch, fontSize) > maxWidth && cur) {
      chunks.push(cur);
      cur = ch;
    } else {
      cur += ch;
    }
  }
  if (cur) chunks.push(cur);
  return chunks;
}

function wrapToWidth(text: string, fontSize: number, maxWidth: number): string[] | null {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length === 0) return null;
  if (maxWidth <= 0) return null;
  const pieces: WrapPiece[] = [];
  for (const w of words) {
    if (estimateTextWidth(w, fontSize) <= maxWidth) {
      pieces.push({ text: w, noSpaceBefore: false });
    } else {
      const chunks = splitLongToken(w, fontSize, maxWidth);
      if (chunks.length === 0 || chunks.some((c) => estimateTextWidth(c, fontSize) > maxWidth)) return null;
      chunks.forEach((c, idx) => pieces.push({ text: c, noSpaceBefore: idx > 0 }));
    }
  }
  const lines: string[] = [];
  let current = "";
  for (const piece of pieces) {
    const sep = !current ? "" : piece.noSpaceBefore ? "" : " ";
    const candidate = `${current}${sep}${piece.text}`;
    if (estimateTextWidth(candidate, fontSize) <= maxWidth) {
      current = candidate;
    } else {
      if (current) lines.push(current);
      current = piece.text;
    }
  }
  if (current) lines.push(current);
  return lines;
}

function stripWs(v: string): string {
  return v.replace(/\s+/g, "");
}

function fitText(
  text: string,
  desiredFont: number,
  minFont: number,
  maxWidth: number,
): { lines: string[]; fontSize: number } {
  const normalized = text.replace(/\s+/g, " ").trim();
  const top = Math.max(minFont, Math.round(desiredFont));
  const bottom = Math.max(10, Math.round(minFont));
  for (let fs = top; fs >= bottom; fs -= 1) {
    const lines = wrapToWidth(normalized, fs, maxWidth);
    if (lines && stripWs(lines.join(" ")) === stripWs(normalized)) return { lines, fontSize: fs };
  }
  throw new StudioCompositionError(
    "text_too_long",
    `The requested text does not fit the creative at a legible size: "${normalized.slice(0, 48)}${normalized.length > 48 ? "..." : ""}"`,
  );
}

function detectOrientation(w: number, h: number): StudioOrientation {
  if (h > w * 1.15) return "portrait";
  if (w > h * 1.15) return "landscape";
  return "square";
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

function buildBoxes(
  spec: StudioTextSpec,
  canvasW: number,
  canvasH: number,
  scale: number,
  hasLogo: boolean,
): { panel: StudioPanel; inner: StudioLayout["inner"]; boxes: StudioLayoutBox[] } {
  const orientation = detectOrientation(canvasW, canvasH);
  const region = reservedRegionFor(orientation);
  const k = clamp(Math.min(canvasW, canvasH) / 1024, 0.55, 1.6) * scale;
  const padding = Math.round(clamp(40 * k, 20, 90));

  let panel: StudioPanel;
  if (region === "right") {
    const width = Math.round(clamp(canvasW * 0.4, 300, 700));
    panel = { x: canvasW - width, y: 0, width, height: canvasH, region };
  } else {
    const height = Math.round(clamp(canvasH * (orientation === "portrait" ? 0.38 : 0.44), 260, 760));
    panel = { x: 0, y: canvasH - height, width: canvasW, height, region };
  }
  const inner = {
    x: panel.x + padding,
    y: panel.y + padding,
    width: panel.width - 2 * padding,
    height: panel.height - 2 * padding,
  };

  const boxes: StudioLayoutBox[] = [];
  let cursor = inner.y;

  const pushText = (
    kind: StudioOverlayBoxKind,
    text: string,
    desired: number,
    min: number,
    gapAfter: number,
  ) => {
    const { lines, fontSize } = fitText(text, desired, min, inner.width);
    const lineHeight = Math.ceil(fontSize * 1.16);
    const width = Math.ceil(Math.max(...lines.map((l) => estimateTextWidth(l, fontSize))));
    let height = lines.length * lineHeight;
    if (kind === "cta") height = Math.ceil(fontSize * 2.1);
    boxes.push({
      kind,
      text: text.replace(/\s+/g, " ").trim(),
      lines,
      x: inner.x,
      y: cursor,
      width: kind === "cta" ? Math.min(inner.width, width + Math.ceil(fontSize * 1.6)) : width,
      height,
      fontSize,
    });
    cursor += height + gapAfter;
  };

  const gap = (n: number) => Math.round(Math.max(8, 18 * k * n));

  if (hasLogo) {
    const logoH = Math.round(clamp(74 * k, 44, 130));
    boxes.push({
      kind: "logo",
      text: "",
      lines: [],
      x: inner.x,
      y: cursor,
      width: logoH * 3,
      height: logoH,
      fontSize: 0,
    });
    cursor += logoH + gap(0.8);
  }
  if (spec.businessName) pushText("businessName", spec.businessName, Math.round(60 * k), Math.round(22 * k), gap(0.6));
  if (spec.headline) pushText("headline", spec.headline, Math.round(40 * k), Math.round(18 * k), gap(0.6));
  for (const extra of spec.extraLines) {
    pushText("extra", extra, Math.round(28 * k), Math.round(16 * k), gap(0.5));
  }
  if (spec.cta) pushText("cta", spec.cta, Math.round(32 * k), Math.round(17 * k), gap(0.7));
  if (spec.website) pushText("website", spec.website, Math.round(28 * k), Math.round(16 * k), 0);

  return { panel, inner, boxes };
}

function relativeLuminance(hex: string): number {
  const h = hex.replace("#", "");
  const full = h.length === 3 ? h.split("").map((c) => c + c).join("") : h;
  const r = parseInt(full.slice(0, 2), 16) / 255;
  const g = parseInt(full.slice(2, 4), 16) / 255;
  const b = parseInt(full.slice(4, 6), 16) / 255;
  const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

export function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const [hi, lo] = la > lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

const PANEL_DARK_HEX = "#070d1a";

/** Deterministic layout assertions: bounds, ordering, contrast, exact text. */
export function validateStudioLayout(layout: StudioLayout, spec: StudioTextSpec): void {
  const eps = 0.51;
  const { inner, panel, canvas, boxes } = layout;

  if (panel.x < -eps || panel.y < -eps || panel.x + panel.width > canvas.width + eps || panel.y + panel.height > canvas.height + eps) {
    throw new StudioCompositionError("layout_invalid", "The text panel exceeds the creative boundaries.");
  }
  for (const box of boxes) {
    if (box.x < inner.x - eps || box.x + box.width > inner.x + inner.width + eps) {
      throw new StudioCompositionError("layout_invalid", `Text "${box.text}" exceeds the panel width (clipping risk).`);
    }
    if (box.y < inner.y - eps || box.y + box.height > inner.y + inner.height + eps) {
      throw new StudioCompositionError("layout_invalid", `Text "${box.text}" exceeds the panel height (clipping risk).`);
    }
    if (box.kind !== "logo") {
      if (box.fontSize < 12) throw new StudioCompositionError("layout_invalid", "Typography fell below the minimum legible size.");
      if (box.lines.join(" ") !== box.text && stripWs(box.lines.join(" ")) !== stripWs(box.text)) {
        throw new StudioCompositionError("layout_invalid", "Wrapped text does not reconstruct to the exact requested string.");
      }
    }
  }
  const ordered = [...boxes].sort((a, b) => a.y - b.y);
  for (let i = 1; i < ordered.length; i++) {
    if (ordered[i].y < ordered[i - 1].y + ordered[i - 1].height - 0.01) {
      throw new StudioCompositionError("layout_invalid", "Text blocks overlap each other.");
    }
  }
  if (contrastRatio(TEXT_LIGHT, PANEL_DARK_HEX) < 4.5 || contrastRatio(CTA_TEXT, CTA_ACCENT) < 4.5) {
    throw new StudioCompositionError("layout_invalid", "Text contrast is below the legibility threshold.");
  }
  for (const required of spec.requiredTexts) {
    if (!boxes.some((b) => b.kind !== "logo" && b.text === required.replace(/\s+/g, " ").trim())) {
      throw new StudioCompositionError("layout_invalid", "A required commercial text value is missing from the composition.");
    }
  }
}

export function planStudioOverlay(
  spec: StudioTextSpec,
  canvas: { width: number; height: number },
  hasLogo: boolean,
): StudioLayout {
  if (!spec.needsOverlay) {
    throw new StudioCompositionError("not_requested", "No commercial text overlay was requested.");
  }
  let lastReason = "";
  for (let scale = 1.0; scale >= 0.55; scale -= 0.05) {
    const { panel, inner, boxes } = buildBoxes(spec, canvas.width, canvas.height, scale, hasLogo);
    const layout: StudioLayout = {
      canvas: { width: canvas.width, height: canvas.height },
      orientation: detectOrientation(canvas.width, canvas.height),
      panel,
      inner,
      boxes,
      accent: CTA_ACCENT,
    };
    try {
      validateStudioLayout(layout, spec);
      return layout;
    } catch (err) {
      if (!(err instanceof StudioCompositionError)) throw err;
      // Only layout overflow is retryable by shrinking the type scale.
      const retryable = boxes.some((b) => b.y + b.height > inner.y + inner.height + 0.51) || err.code === "text_too_long";
      if (!retryable) throw err;
      lastReason = err.message;
    }
  }
  throw new StudioCompositionError(
    "layout_overflow",
    lastReason || "The requested commercial text is too long to fit the creative legibly.",
  );
}

// ── SVG rendering ────────────────────────────────────────────────────────────

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function renderStudioOverlaySvg(
  layout: StudioLayout,
  logoPng?: { dataUri: string } | null,
): string {
  const { canvas, panel, boxes } = layout;
  const gradId = "panelGrad";
  const isRight = panel.region === "right";
  const x1 = isRight ? "0" : "0";
  const y1 = isRight ? "0" : "0";
  const x2 = isRight ? "1" : "0";
  const y2 = isRight ? "0" : "1";
  const parts: string[] = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${canvas.width}" height="${canvas.height}" viewBox="0 0 ${canvas.width} ${canvas.height}">`,
  );
  parts.push(
    `<defs><linearGradient id="${gradId}" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}">` +
      `<stop offset="0" stop-color="#050b16" stop-opacity="0.62"/>` +
      `<stop offset="0.35" stop-color="#050b16" stop-opacity="0.88"/>` +
      `<stop offset="1" stop-color="#040913" stop-opacity="0.95"/>` +
      `</linearGradient></defs>`,
  );
  parts.push(
    `<rect x="${panel.x}" y="${panel.y}" width="${panel.width}" height="${panel.height}" fill="url(#${gradId})"/>`,
  );
  // Accent bar along the panel's leading edge.
  if (isRight) {
    parts.push(
      `<rect x="${panel.x}" y="${panel.y}" width="6" height="${panel.height}" fill="${layout.accent}"/>`,
    );
  } else {
    parts.push(
      `<rect x="${panel.x}" y="${panel.y}" width="${panel.width}" height="6" fill="${layout.accent}"/>`,
    );
  }

  for (const box of boxes) {
    if (box.kind === "logo") {
      if (logoPng) {
        const w = box.width;
        parts.push(
          `<image x="${box.x}" y="${box.y}" width="${w}" height="${box.height}" preserveAspectRatio="xMinYMid meet" href="${logoPng.dataUri}"/>`,
        );
      }
      continue;
    }
    if (box.kind === "cta") {
      const rx = Math.round(box.height / 2);
      parts.push(
        `<rect x="${box.x}" y="${box.y}" width="${box.width}" height="${box.height}" rx="${rx}" ry="${rx}" fill="${layout.accent}"/>`,
      );
      const textW = estimateTextWidth(box.text, box.fontSize);
      const tx = box.x + (box.width - textW) / 2;
      const ty = box.y + box.height / 2 + box.fontSize * 0.36;
      parts.push(
        `<text x="${tx.toFixed(1)}" y="${ty.toFixed(1)}" font-family="${FONT_FAMILY}" font-weight="bold" font-size="${box.fontSize}" fill="${CTA_TEXT}">${esc(box.text)}</text>`,
      );
      continue;
    }
    const lineHeight = Math.ceil(box.fontSize * 1.16);
    box.lines.forEach((line, i) => {
      const baseline = box.y + i * lineHeight + box.fontSize * 0.86;
      const weight = box.kind === "businessName" ? "bold" : box.kind === "headline" ? "bold" : "bold";
      const fill = box.kind === "website" ? "#eaf6ff" : TEXT_LIGHT;
      parts.push(
        `<text x="${box.x}" y="${baseline.toFixed(1)}" font-family="${FONT_FAMILY}" font-weight="${weight}" font-size="${box.fontSize}" fill="${fill}">${esc(line)}</text>`,
      );
    });
  }
  parts.push("</svg>");
  return parts.join("");
}

// ── Background fetch + logo fetch ────────────────────────────────────────────

const MAX_BACKGROUND_BYTES = 25 * 1024 * 1024;
const MAX_LOGO_BYTES = 2 * 1024 * 1024;

export async function downloadImageBytes(url: string, timeoutMs = 20_000): Promise<Buffer> {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new StudioCompositionError("background_unavailable", `Generated background download failed (HTTP ${res.status}).`);
  const type = res.headers.get("content-type") ?? "";
  if (!type.startsWith("image/")) throw new StudioCompositionError("background_unavailable", "Generated background is not an image.");
  const bytes = Buffer.from(await res.arrayBuffer());
  if (!bytes.length || bytes.length > MAX_BACKGROUND_BYTES) {
    throw new StudioCompositionError("background_unavailable", "Generated background has an invalid size.");
  }
  return bytes;
}

async function fetchLogoBytes(url: string): Promise<Buffer> {
  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(6000) });
  } catch {
    throw new StudioCompositionError("logo_unavailable", "The requested business logo could not be retrieved.");
  }
  if (!res.ok) throw new StudioCompositionError("logo_unavailable", `The requested business logo could not be retrieved (HTTP ${res.status}).`);
  const type = res.headers.get("content-type") ?? "";
  if (!type.startsWith("image/")) throw new StudioCompositionError("logo_unavailable", "The business logo source is not an image.");
  const bytes = Buffer.from(await res.arrayBuffer());
  if (!bytes.length || bytes.length > MAX_LOGO_BYTES) throw new StudioCompositionError("logo_unavailable", "The business logo has an invalid size.");
  return bytes;
}

// ── Composition ──────────────────────────────────────────────────────────────

export interface ComposeStudioResult {
  buffer: Buffer;
  mimeType: "image/jpeg";
  layout: StudioLayout;
  width: number;
  height: number;
}

export interface ComposeStudioParams {
  background: Buffer;
  spec: StudioTextSpec;
  expected?: { width: number; height: number };
}

/**
 * Deterministically composes the requested commercial text over the generated
 * background and returns the final raster JPEG. Throws StudioCompositionError
 * when the creative cannot be composed legibly - callers must surface that
 * failure instead of returning an incomplete advertisement as a success.
 */
export async function composeStudioCreative(params: ComposeStudioParams): Promise<ComposeStudioResult> {
  const { background, spec } = params;
  if (!spec.needsOverlay) throw new StudioCompositionError("not_requested", "No commercial text overlay was requested.");

  let meta: SharpMetadata;
  try {
    meta = await sharp(background).metadata();
  } catch {
    throw new StudioCompositionError("background_invalid", "The generated background could not be decoded.");
  }
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  if (!width || !height) throw new StudioCompositionError("background_invalid", "The generated background has no dimensions.");
  if (params.expected && (params.expected.width !== width || params.expected.height !== height)) {
    throw new StudioCompositionError("background_dimensions", "The generated background dimensions do not match the requested canvas.");
  }

  const hasLogo = Boolean(spec.logoRequested && spec.logoUrl);
  const layout = planStudioOverlay(spec, { width, height }, hasLogo);

  let logoDataUri: string | null = null;
  if (hasLogo && spec.logoUrl) {
    const logoRaw = await fetchLogoBytes(spec.logoUrl);
    const logoBox = layout.boxes.find((b) => b.kind === "logo");
    const targetH = logoBox?.height ?? 64;
    try {
      const png = await sharp(logoRaw)
        .resize({ height: targetH, fit: "inside", withoutEnlargement: false })
        .png()
        .toBuffer();
      logoDataUri = `data:image/png;base64,${png.toString("base64")}`;
    } catch {
      throw new StudioCompositionError("logo_unavailable", "The business logo could not be decoded.");
    }
  }

  const svg = renderStudioOverlaySvg(layout, logoDataUri ? { dataUri: logoDataUri } : null);

  let composed: Buffer;
  try {
    composed = await sharp(background)
      .resize(width, height, { fit: "cover" })
      .composite([{ input: Buffer.from(svg) }])
      .jpeg({ quality: 92 })
      .toBuffer();
  } catch {
    throw new StudioCompositionError("render_failed", "The commercial text layer could not be rendered onto the image.");
  }

  const finalMeta = await sharp(composed).metadata();
  if (finalMeta.width !== width || finalMeta.height !== height || finalMeta.format !== "jpeg") {
    throw new StudioCompositionError("render_failed", "The composed creative failed its integrity check.");
  }

  return { buffer: composed, mimeType: "image/jpeg", layout, width, height };
}
