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

const TEXT_INTENT = /\b(typography|text|headline|heading|title|badge|logo|brand(?:ing|ed)?|call[\s-]to[\s-]action|cta|button|url|website|web\s+address|banner|advert(?:isement|ising)?|poster|infographic|graphic|slogan|tagline|wording|lettering|caption|sign|label|wordmark)\b|botón|boton|título|titulo|texto|marca|logotipo|anuncio|póster|etiqueta|bouton|titre|texte|marque|site web|affiche|publicité|étiquette|schaltfläche|titel|marke|anzeige|beschriftung|botão|botao|anúncio|anuncio|pôster|campanha|标题|文字|品牌|标志|徽标|海报|横幅|按钮|网址|网站|标签|广告|宣传|标语/i;

const CTA_INTENT = /\b(call[\s-]to[\s-]action|cta|button|botón|boton|llamada a la acci[oó]n|bouton|appel [àa] l'action|schaltfl[äa]che|handlungsaufforderung|bot[ãa]o|chamada [àa] a[çc][ãa]o)\b/i;
const BRAND_INTENT = /\b(brand(?:ing|ed)?|logo|badge|business\s+name|brand\s+name)\b/i;
const WEBSITE_INTENT = /\b(url|website|web\s+address|domain|link)\b/i;
const LOGO_INTENT = /\blogo\b/i;

const CTA_WORDING =
  /\b(sign\s*up|signup|book|shop|learn\s+more|start|order|call|visit|try|get\s+started|join|subscribe|download|register|claim|buy|schedule|contact|discover|explore|apply|enroll|enrol|reserve|save|redeem|request|talk\s+to|reach\s+out|click|follow|watch|reg[ií]strate|suscr[ií]bete|compra|reserva|descubre|empieza|obt[eé]n|solicita|cont[aá]ctanos|inscr[ií]bete|jetzt|sichern|buchen|entdecken|inscrivez|r[eé]servez|d[eé]couvrez|inscreva|compre|saiba)\b/i;

/** Explicit "photography only / no text" instructions: never force an overlay. */
const PHOTO_ONLY_INTENT =
  /\b(?:no|without|zero)\s+(?:any\s+)?(?:text|wording|copy|lettering|typography|type|overlay|branding|captions?|labels?|graphics?)\b|\b(?:text|copy|overlay|branding)[-\s]?free\b|\b(?:photo|photography|image|picture|shot)\s*[-\s]?only\b|\bonly\s+(?:a\s+|the\s+)?(?:photo|photograph|picture|image|shot)\b|\bjust\s+(?:a\s+|the\s+)?(?:photo|photograph|picture|image|shot)\b|\b(?:plain|clean|unbranded)\s+(?:photo|photograph|picture|image)\b|\bsin\s+(?:texto|textos|marca|logotipo)\b|\bsolo\s+(?:foto|imagen)\b|\bs[oó]lo\s+(?:foto|imagen)\b|\bohne\s+text\b|\bnur\s+foto\b|\bsans\s+texte\b|\btexte\s+libre\b|\bsem\s+texto\b|\bsomente\s+foto\b/i;

/** Negated elements are not requests: strip them before intent detection. */
const NEGATED_ELEMENT =
  /\b(?:no|without|zero)\s+(?:any\s+)?(?:logos?|branding|text|wording|copy|lettering|typography|type|overlay|graphics?|captions?|labels?)\b/gi;

/** "No logo" must be honoured too - the logo is part of the composed layer. */
const NO_LOGO_INTENT = /\b(?:no|without|zero)\s+(?:any\s+)?logos?\b/i;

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
  options: { defaultCta?: string } = {},
): StudioTextSpec {
  const prompt = cleanText(userPrompt);
  const overrideBusiness = cleanText(overrides.businessName);
  const overrideHeadline = cleanText(overrides.headline);
  const overrideCta = cleanText(overrides.cta);
  const overrideWebsite = stripTrailingPunctuation(cleanText(overrides.website));
  const hasOverride = Boolean(overrideBusiness || overrideHeadline || overrideCta || overrideWebsite);

  // Explicit photography-only / no-text instruction: never force an overlay.
  if (PHOTO_ONLY_INTENT.test(prompt) && !hasOverride) {
    return { needsOverlay: false, extraLines: [], logoRequested: false, logoUrl: null, requiredTexts: [] };
  }

  // Blank brief: the advertised automatic branded creative. Business name,
  // headline, supporting line, CTA, website, logo and design direction are
  // derived from the project's own intelligence instead of returning the raw
  // background photograph. Customer-entered text overrides always win.
  if (!prompt) {
    return deriveAutomaticStudioText(ctx, { defaultCta: options.defaultCta, overrides });
  }

  // "no text", "no logo" and similar negations must not register as requests.
  const intentPrompt = prompt.replace(NEGATED_ELEMENT, " ").replace(/\s+/g, " ").trim();

  const earlyUrls = collectUrls(intentPrompt);
  const textIntent = TEXT_INTENT.test(intentPrompt) || earlyUrls.length > 0;
  const logoRequested =
    (LOGO_INTENT.test(intentPrompt) || /\blogo\b/i.test(overrideHeadline)) && !NO_LOGO_INTENT.test(prompt);
  const businessNameIntent = BRAND_INTENT.test(intentPrompt);
  const ctaIntent = CTA_INTENT.test(intentPrompt);
  const websiteIntent = WEBSITE_INTENT.test(intentPrompt);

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
      /(button|cta|call[\s-]to[\s-]action|says|reads|bot[oó]n|bouton|schaltfl[äa]che|bot[ãa]o)\s*[:：]?\s*$/.test(recentBefore);
    const isProjectName = projectName && q.toLowerCase() === projectName.toLowerCase();
    const brandWord = businessNameIntent || /(brand|logo|badge|named|called|business\s+name|company|marca|logotipo|marque|marke|nome)\b/.test(before);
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
  if (!cta && ctaIntent) cta = cleanText(options.defaultCta) || "Learn More";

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

// ── Automatic commercial composition (blank brief) ───────────────────────────

/** Domain labels that are never the brand token of a domain-named project. */
const AUTO_DOMAIN_NOISE = new Set([
  "com", "net", "org", "io", "co", "biz", "info", "xyz", "tech", "online", "store", "shop", "site", "app", "dev",
  "ai", "me", "tv", "edu", "gov", "uk", "ca", "de", "fr", "za", "gh", "ke", "us", "au", "in", "br", "mx", "ng",
  "www", "web", "mail",
]);

const TRAILING_CONNECTOR =
  /\s+(?:and|or|but|for|with|to|of|in|on|at|by|the|a|an|that|which|from|as|while|plus|including|your|our|their|its)$/i;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function looksLikeDomain(value: string): boolean {
  return /^(?:https?:\/\/)?(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}(?::\d+)?(?:\/[^\s]*)?$/i.test(value);
}

/**
 * Business name for an automatic creative. Uses the authoritative project name;
 * when the project is named after its own domain (e.g. "ng.brand.com") the brand
 * token is taken from the domain and re-cased to the exact casing the project's
 * own business intelligence already uses.
 */
export function deriveStudioBusinessName(ctx: StudioBusinessContext | null): string | undefined {
  const raw = cleanText(ctx?.project.name);
  if (!raw) return undefined;
  if (!looksLikeDomain(raw)) return raw;
  const labels = hostOf(raw).split(".").filter(Boolean);
  const core = labels.filter((l) => !AUTO_DOMAIN_NOISE.has(l.toLowerCase()));
  const candidates = core.length > 0 ? core : labels;
  const token = [...candidates].sort((a, b) => b.length - a.length)[0];
  if (!token) return undefined;
  const corpus = [
    cleanText(ctx?.analysis?.businessSummary),
    cleanText(ctx?.analysis?.uniqueValueProposition),
    cleanText(ctx?.analysis?.brandPositioning),
    cleanText(ctx?.strategy?.positioningStatement),
  ].join(" ");
  const exact = corpus.match(new RegExp(`\\b${escapeRegExp(token)}\\b`, "i"));
  return exact ? exact[0] : token.charAt(0).toUpperCase() + token.slice(1);
}

function firstSentenceOf(text: string): string {
  const t = cleanText(text);
  if (!t) return "";
  const match = t.match(/^(.{3,260}?[.!?])(?=\s|$)/);
  const sentence = match ? match[1] : t;
  return sentence.replace(/[.!?]+$/, "").trim();
}

function shortenToBudget(text: string, budget: number): string {
  const t = cleanText(text);
  if (t.length <= budget) return t;
  let cut = t.slice(0, budget);
  const lastSpace = cut.lastIndexOf(" ");
  if (lastSpace > 0) cut = cut.slice(0, lastSpace);
  cut = cut.replace(/[\s,;:.\---]+$/, "");
  let previous = "";
  while (cut !== previous) {
    previous = cut;
    cut = cut.replace(TRAILING_CONNECTOR, "");
  }
  return cut.trim();
}

export interface StudioAutoTextOptions {
  /** Localized, offer-free CTA used when the customer did not write one. */
  defaultCta?: string;
  /** Customer-entered text overrides always win over derived copy. */
  overrides?: StudioTextOverrides;
}

/**
 * Automatic branded commercial composition for a blank brief: business name,
 * headline, supporting line, CTA, website, logo and (via selectStudioDesign)
 * the design direction are all derived from the project's existing business
 * intelligence. Nothing is invented - every line is lifted from the project's
 * own analysis, which is already generated in the project's output language -
 * and a line is omitted rather than fabricated when no grounded source exists.
 */
export function deriveAutomaticStudioText(
  ctx: StudioBusinessContext | null,
  options: StudioAutoTextOptions = {},
): StudioTextSpec {
  const overrides = options.overrides ?? {};
  const overrideBusiness = cleanText(overrides.businessName);
  const overrideHeadline = cleanText(overrides.headline);
  const overrideCta = cleanText(overrides.cta);
  const overrideWebsite = stripTrailingPunctuation(cleanText(overrides.website));
  const analysis = ctx?.analysis ?? {};

  const businessName = overrideBusiness || deriveStudioBusinessName(ctx) || undefined;

  const headlineSources: Array<[string, string]> = [
    ["businessSummary", cleanText(analysis.businessSummary)],
    ["uniqueValueProposition", cleanText(analysis.uniqueValueProposition)],
    ["positioningStatement", cleanText(ctx?.strategy?.positioningStatement)],
    ["brandPositioning", cleanText(analysis.brandPositioning)],
    ["customerBenefits", cleanText(analysis.customerBenefits)],
  ];
  let headline: string | undefined = overrideHeadline || undefined;
  let headlineSource = overrideHeadline ? "override" : "";
  if (!headline) {
    for (const [field, value] of headlineSources) {
      const candidate = shortenToBudget(firstSentenceOf(value), 110);
      if (candidate.length < 12) continue;
      if (businessName && candidate.toLowerCase() === businessName.toLowerCase()) continue;
      headline = candidate;
      headlineSource = field;
      break;
    }
  }

  const supportingSources: Array<[string, string]> = [
    ["customerBenefits", cleanText(analysis.customerBenefits)],
    ["uniqueValueProposition", cleanText(analysis.uniqueValueProposition)],
    ["products", cleanText(analysis.products)],
    ["services", cleanText(analysis.services)],
    ["targetCustomers", cleanText(analysis.targetCustomers)],
    ["brandPositioning", cleanText(analysis.brandPositioning)],
  ];
  let supporting: string | undefined;
  // An explicit customer headline defines the message: never add derived copy beside it.
  if (!overrideHeadline) {
    for (const [field, value] of supportingSources) {
      if (field === headlineSource) continue;
      const candidate = shortenToBudget(firstSentenceOf(value), 86);
      if (candidate.length < 12) continue;
      if (headline && candidate.toLowerCase() === headline.toLowerCase()) continue;
      supporting = candidate;
      break;
    }
  }

  const website =
    overrideWebsite || hostOf(stripTrailingPunctuation(cleanText(ctx?.project.websiteUrl))) || undefined;
  const cta = overrideCta || cleanText(options.defaultCta) || "Learn More";
  const logoUrl = cleanText(ctx?.project.logoUrl) || null;
  const extraLines = supporting ? [supporting] : [];
  const requiredTexts = [businessName, headline, ...extraLines, cta, website].filter((v): v is string => Boolean(v));

  return {
    needsOverlay: requiredTexts.length > 0 || Boolean(logoUrl),
    businessName,
    headline,
    cta,
    website,
    extraLines,
    logoRequested: Boolean(logoUrl),
    logoUrl,
    requiredTexts,
  };
}

// ── Deterministic layout ─────────────────────────────────────────────────────

export type StudioOverlayBoxKind = "logo" | "businessName" | "headline" | "extra" | "cta" | "website";

export interface StudioDesignProfile {
  id: "edtech" | "luxury" | "healthcare" | "retail" | "corporate" | "editorial";
  surface: "card" | "editorial" | "scrim-side";
  bgHex: string;
  textHex: string;
  accentHex: string;
  ctaTextHex: string;
  ctaShape: "pill" | "rounded" | "block" | "outline";
  align: "left" | "center";
  brandFont: string;
  bodyFont: string;
  serifBrand: boolean;
  letterSpacingBrand: number;
  radius: number;
}

const FONT_SANS = "DejaVu Sans, WenQuanYi Zen Hei, Liberation Sans, sans-serif";
const FONT_CONDENSED = "Liberation Sans Narrow, DejaVu Sans, sans-serif";
const FONT_SERIF = "Liberation Serif, DejaVu Serif, serif";

const DESIGN_PROFILES: Record<Exclude<StudioDesignProfile["id"], "editorial">, StudioDesignProfile> = {
  edtech: {
    id: "edtech", surface: "editorial", bgHex: "#0d1b2a", textHex: "#ffffff", accentHex: "#f4a300",
    ctaTextHex: "#1a1200", ctaShape: "pill", align: "left", brandFont: FONT_SANS, bodyFont: FONT_SANS,
    serifBrand: false, letterSpacingBrand: 0.5, radius: 28,
  },
  luxury: {
    id: "luxury", surface: "editorial", bgHex: "#0c0f0a", textHex: "#f6f1e4", accentHex: "#c9a227",
    ctaTextHex: "#f6f1e4", ctaShape: "outline", align: "left", brandFont: FONT_SERIF, bodyFont: FONT_SANS,
    serifBrand: true, letterSpacingBrand: 2.5, radius: 2,
  },
  healthcare: {
    id: "healthcare", surface: "editorial", bgHex: "#082b33", textHex: "#f4fafb", accentHex: "#5eead4",
    ctaTextHex: "#04222b", ctaShape: "pill", align: "left", brandFont: FONT_SANS, bodyFont: FONT_SANS,
    serifBrand: false, letterSpacingBrand: 0.3, radius: 22,
  },
  retail: {
    id: "retail", surface: "editorial", bgHex: "#241209", textHex: "#fff7ed", accentHex: "#f97316",
    ctaTextHex: "#1a0c04", ctaShape: "pill", align: "left", brandFont: FONT_CONDENSED, bodyFont: FONT_SANS,
    serifBrand: false, letterSpacingBrand: 0, radius: 30,
  },
  corporate: {
    id: "corporate", surface: "scrim-side", bgHex: "#0b2545", textHex: "#f4f8ff", accentHex: "#4f8ef7",
    ctaTextHex: "#04122b", ctaShape: "block", align: "left", brandFont: FONT_CONDENSED, bodyFont: FONT_SANS,
    serifBrand: false, letterSpacingBrand: 0.4, radius: 6,
  },
};

const EDITORIAL_VARIANTS: StudioDesignProfile[] = [
  { ...DESIGN_PROFILES.corporate, id: "editorial", surface: "editorial", bgHex: "#101827", textHex: "#ffffff", accentHex: "#22d3ee", ctaTextHex: "#04222b", ctaShape: "pill", brandFont: FONT_SANS, letterSpacingBrand: 0, radius: 999 },
  { ...DESIGN_PROFILES.corporate, id: "editorial", surface: "editorial", bgHex: "#1a1026", textHex: "#faf5ff", accentHex: "#a78bfa", ctaTextHex: "#170f26", ctaShape: "rounded", brandFont: FONT_SANS, letterSpacingBrand: 0.2, radius: 16 },
  { ...DESIGN_PROFILES.corporate, id: "editorial", surface: "editorial", bgHex: "#0f1f17", textHex: "#f4fff8", accentHex: "#34d399", ctaTextHex: "#06231a", ctaShape: "block", brandFont: FONT_SANS, letterSpacingBrand: 0, radius: 6 },
];

const INDUSTRY_KEYWORDS: Array<{ test: RegExp; id: Exclude<StudioDesignProfile["id"], "editorial"> }> = [
  { test: /\b(luxury|real estate|property|properties|realtor|estate|villa|mansion|residences?|architecture|immobilier|bienes raíces|immobilien|imóveis)\b/i, id: "luxury" },
  { test: /\b(dental|dentist|clinic|health|medical|doctor|hospital|therapy|wellness|pharma|orthodont|dermatolog|salud|gesundheit|santé|saúde)\b/i, id: "healthcare" },
  { test: /\b(retail|shop|store|boutique|fashion|bakery|café|cafe|restaurant|food|grocery|salon|barber|e-?commerce|storefront)\b/i, id: "retail" },
  { test: /\b(consulting|consultancy|law|legal|finance|financial|accounting|insurance|audit|b2b|advisory|banking)\b/i, id: "corporate" },
  { test: /\b(education|educational|edtech|school|learning|student|students|course|university|academy|tutor|tutoring|exam|curriculum|classroom)\b/i, id: "edtech" },
];

/**
 * Chooses the adaptive visual design for a creative from business intelligence
 * and the customer's brief/style. Deterministic; no hardcoded business.
 */
export function selectStudioDesign(params: {
  ctx: StudioBusinessContext | null;
  prompt?: string;
  style?: string;
  businessName?: string;
  language?: string;
}): StudioDesignProfile {
  const haystack = [
    params.ctx?.analysis?.industry ?? "",
    params.ctx?.analysis?.products ?? "",
    params.ctx?.analysis?.services ?? "",
    params.ctx?.analysis?.businessSummary ?? "",
    params.ctx?.project.name ?? "",
    params.prompt ?? "",
    params.style ?? "",
  ].join(" \n ");
  for (const k of INDUSTRY_KEYWORDS) {
    if (k.test.test(haystack)) {
      const profile = { ...DESIGN_PROFILES[k.id] };
      // Style override: a photographic/illustration style nudges retail/corporate
      // towards a full-bleed layout rather than a card, keeping images dominant.
      if ((params.style === "photorealistic" || params.style === "cinematic") && profile.surface === "card" && k.id === "retail") {
        return { ...EDITORIAL_VARIANTS[0], accentHex: profile.accentHex, ctaTextHex: profile.ctaTextHex };
      }
      return profile;
    }
  }
  const seed = params.businessName || params.ctx?.project.name || "growthforge";
  let h = 0;
  for (const ch of seed) h = (h * 31 + ch.codePointAt(0)!) >>> 0;
  return { ...EDITORIAL_VARIANTS[h % EDITORIAL_VARIANTS.length] };
}

export interface StudioLayoutBox {
  kind: StudioOverlayBoxKind;
  text: string;
  lines: string[];
  x: number;
  y: number;
  width: number;
  height: number;
  fontSize: number;
  align: "left" | "center";
}

export interface StudioLayout {
  canvas: { width: number; height: number };
  orientation: StudioOrientation;
  panel: StudioPanel;
  inner: { x: number; y: number; width: number; height: number };
  boxes: StudioLayoutBox[];
  accent: string;
  design: StudioDesignProfile;
}

export type StudioPanel = { x: number; y: number; width: number; height: number; region: ReservedRegion };

const CTA_TEXT = "#04121f";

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

export function estimateTextWidth(text: string, fontSize: number, letterSpacing = 0): number {
  let sum = 0;
  for (const ch of text) sum += charFactor(ch);
  return sum * fontSize + Math.max(0, [...text].length - 1) * letterSpacing;
}

interface WrapPiece { text: string; noSpaceBefore: boolean }

function splitLongToken(token: string, fontSize: number, maxWidth: number): string[] {
  const chunks: string[] = [];
  let cur = "";
  for (const ch of token) {
    if (estimateTextWidth(cur + ch, fontSize) > maxWidth && cur) {
      chunks.push(cur); cur = ch;
    } else { cur += ch; }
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
    if (estimateTextWidth(w, fontSize) <= maxWidth) pieces.push({ text: w, noSpaceBefore: false });
    else {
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
    if (estimateTextWidth(candidate, fontSize) <= maxWidth) current = candidate;
    else { if (current) lines.push(current); current = piece.text; }
  }
  if (current) lines.push(current);
  return lines;
}

function stripWs(v: string): string {
  return v.replace(/\s+/g, "");
}

function fitText(text: string, desiredFont: number, minFont: number, maxWidth: number): { lines: string[]; fontSize: number } {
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

/**
 * Subject-aware placement: measure edge energy (fine detail) in the two
 * reserved regions of the actual background and prefer the calmer one as the
 * text surface. Without this the panel always lands on the orientation
 * default (usually the bottom), which can sit on top of a face or product.
 *
 * The prompt asks the generator to leave the default region clear, so the
 * alternative is chosen only when it is clearly calmer (25% less detail),
 * and any analysis failure falls back to the default.
 */
export async function chooseQuietRegion(image: Buffer, fallback: ReservedRegion): Promise<ReservedRegion> {
  try {
    const { data, info } = await sharp(image)
      .resize(64, 64, { fit: "inside" })
      .greyscale()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const w = info.width;
    const h = info.height;
    if (w < 4 || h < 4) return fallback;
    const energy = (x0: number, y0: number, x1: number, y1: number) => {
      let sum = 0;
      let count = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = y * w + x;
          const v = data[i] ?? 0;
          if (x + 1 < w) sum += Math.abs(v - (data[i + 1] ?? v));
          if (y + 1 < h) sum += Math.abs(v - (data[i + w] ?? v));
          count++;
        }
      }
      return count > 0 ? sum / count : 0;
    };
    const bottom = energy(0, Math.floor(h * 0.55), w, h);
    const right = energy(Math.floor(w * 0.6), 0, w, h);
    const other: ReservedRegion = fallback === "bottom" ? "right" : "bottom";
    const fallbackEnergy = fallback === "bottom" ? bottom : right;
    const otherEnergy = fallback === "bottom" ? right : bottom;
    return otherEnergy < fallbackEnergy * 0.75 ? other : fallback;
  } catch {
    return fallback;
  }
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

function buildBoxes(spec: StudioTextSpec, canvasW: number, canvasH: number, scale: number, hasLogo: boolean, design: StudioDesignProfile, regionOverride?: ReservedRegion): { panel: StudioPanel; inner: StudioLayout["inner"]; boxes: StudioLayoutBox[] } {
  const orientation = detectOrientation(canvasW, canvasH);
  const region = regionOverride ?? reservedRegionFor(orientation);
  const k = clamp(Math.min(canvasW, canvasH) / 1024, 0.55, 1.6) * scale;
  const margin = Math.round(clamp(26 * k, 14, 52));
  const padding = Math.round(clamp((design.surface === "card" ? 44 : 40) * k, 20, 90));

  let panel: StudioPanel;
  if (design.surface === "card") {
    if (region === "right") {
      const width = Math.round(clamp(canvasW * 0.4, 310, 680));
      panel = { x: canvasW - width - margin, y: margin, width, height: canvasH - 2 * margin, region };
    } else {
      const height = Math.round(clamp(canvasH * (orientation === "portrait" ? 0.36 : 0.42), 250, 720));
      panel = { x: margin, y: canvasH - height - margin, width: canvasW - 2 * margin, height, region };
    }
  } else if (design.surface === "editorial") {
    if (region === "right") {
      const width = Math.round(clamp(canvasW * 0.5, 380, 860));
      panel = { x: 0, y: 0, width, height: canvasH, region };
    } else {
      const height = Math.round(clamp(canvasH * (orientation === "portrait" ? 0.44 : 0.5), 280, 820));
      panel = { x: 0, y: canvasH - height, width: canvasW, height, region };
    }
  } else {
    if (region === "right") {
      const width = Math.round(clamp(canvasW * 0.42, 310, 700));
      panel = { x: canvasW - width, y: 0, width, height: canvasH, region };
    } else {
      const height = Math.round(clamp(canvasH * (orientation === "portrait" ? 0.38 : 0.44), 260, 760));
      panel = { x: 0, y: canvasH - height, width: canvasW, height, region };
    }
  }
  const inner = { x: panel.x + padding, y: panel.y + padding, width: panel.width - 2 * padding, height: panel.height - 2 * padding };

  const boxes: StudioLayoutBox[] = [];
  let cursor = inner.y;
  const align = design.align;

  const pushText = (kind: StudioOverlayBoxKind, text: string, desired: number, min: number, gapAfter: number) => {
    const { lines, fontSize } = fitText(text, desired, min, inner.width);
    const ls = kind === "businessName" ? design.letterSpacingBrand : 0;
    const lineHeight = Math.ceil(fontSize * 1.16);
    const width = Math.ceil(Math.max(...lines.map((l) => estimateTextWidth(l, fontSize, ls))));
    let height = lines.length * lineHeight;
    if (kind === "cta") height = Math.ceil(fontSize * 2.1);
    const boxWidth = kind === "cta" && design.ctaShape !== "block" && design.ctaShape !== "outline"
      ? Math.min(inner.width, width + Math.ceil(fontSize * 1.6))
      : kind === "cta" ? Math.min(inner.width, width + Math.ceil(fontSize * 1.1)) : width;
    const x = align === "center" ? inner.x + (inner.width - boxWidth) / 2 : inner.x;
    boxes.push({ kind, text: text.replace(/\s+/g, " ").trim(), lines, x, y: cursor, width: boxWidth, height, fontSize, align });
    cursor += height + gapAfter;
  };

  const gap = (n: number) => Math.round(Math.max(8, 18 * k * n));

  if (hasLogo) {
    const logoH = Math.round(clamp(74 * k, 44, 130));
    const boxW = logoH * 3;
    boxes.push({ kind: "logo", text: "", lines: [], x: align === "center" ? inner.x + (inner.width - boxW) / 2 : inner.x, y: cursor, width: boxW, height: logoH, fontSize: 0, align });
    cursor += logoH + gap(0.8);
  }
  if (spec.businessName) pushText("businessName", spec.businessName, Math.round((design.serifBrand ? 56 : 60) * k), Math.round(22 * k), gap(0.6));
  if (spec.headline) pushText("headline", spec.headline, Math.round(40 * k), Math.round(18 * k), gap(0.6));
  for (const extra of spec.extraLines) pushText("extra", extra, Math.round(28 * k), Math.round(16 * k), gap(0.5));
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

/** Deterministic layout assertions: bounds, ordering, contrast, exact text. */
export function validateStudioLayout(layout: StudioLayout, spec: StudioTextSpec): void {
  const eps = 0.51;
  const { inner, panel, canvas, boxes, design } = layout;

  if (panel.x < -eps || panel.y < -eps || panel.x + panel.width > canvas.width + eps || panel.y + panel.height > canvas.height + eps) {
    throw new StudioCompositionError("layout_invalid", "The text surface exceeds the creative boundaries.");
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
  const ctaPair = design.ctaShape === "outline" ? { fg: design.accentHex, bg: design.bgHex } : { fg: design.ctaTextHex, bg: design.accentHex };
  if (contrastRatio(design.textHex, design.bgHex) < 4.5 || contrastRatio(ctaPair.fg, ctaPair.bg) < 4.5) {
    throw new StudioCompositionError("layout_invalid", "Text contrast is below the legibility threshold.");
  }
  for (const required of spec.requiredTexts) {
    if (!boxes.some((b) => b.kind !== "logo" && b.text === required.replace(/\s+/g, " ").trim())) {
      throw new StudioCompositionError("layout_invalid", "A required commercial text value is missing from the composition.");
    }
  }
}

export function planStudioOverlay(spec: StudioTextSpec, canvas: { width: number; height: number }, hasLogo: boolean, design?: StudioDesignProfile, region?: ReservedRegion): StudioLayout {
  if (!spec.needsOverlay) throw new StudioCompositionError("not_requested", "No commercial text overlay was requested.");
  const prof = design ?? selectStudioDesign({ ctx: null, businessName: spec.businessName });
  let lastReason = "";
  for (let scale = 1.0; scale >= 0.55; scale -= 0.05) {
    const { panel, inner, boxes } = buildBoxes(spec, canvas.width, canvas.height, scale, hasLogo, prof, region);
    const layout: StudioLayout = {
      canvas: { width: canvas.width, height: canvas.height },
      orientation: detectOrientation(canvas.width, canvas.height),
      panel, inner, boxes, accent: prof.accentHex, design: prof,
    };
    try {
      validateStudioLayout(layout, spec);
      return layout;
    } catch (err) {
      if (!(err instanceof StudioCompositionError)) throw err;
      const retryable = boxes.some((b) => b.y + b.height > inner.y + inner.height + 0.51) || err.code === "text_too_long";
      if (!retryable) throw err;
      lastReason = err.message;
    }
  }
  throw new StudioCompositionError("layout_overflow", lastReason || "The requested commercial text is too long to fit the creative legibly.");
}

// ── SVG rendering ────────────────────────────────────────────────────────────

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function renderStudioOverlaySvg(layout: StudioLayout, logoPng?: { dataUri: string } | null): string {
  const { canvas, panel, boxes, design } = layout;
  const gradId = "surfaceGrad";
  const isRight = panel.region === "right";
  const parts: string[] = [];
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${canvas.width}" height="${canvas.height}" viewBox="0 0 ${canvas.width} ${canvas.height}">`);

  // Surface: solid card / soft gradient scrim. Direction depends on the design.
  if (design.surface === "card") {
    parts.push(
      `<rect x="${panel.x}" y="${panel.y}" width="${panel.width}" height="${panel.height}" rx="${Math.round(design.radius * 0.6)}" fill="${design.bgHex}" fill-opacity="0.97"/>`,
    );
    // thin brand accent edge
    if (isRight) {
      parts.push(`<rect x="${panel.x}" y="${panel.y}" width="${Math.round(design.radius * 0.22)}" height="${panel.height}" rx="${Math.round(design.radius * 0.11)}" fill="${design.accentHex}"/>`);
    } else {
      parts.push(`<rect x="${panel.x}" y="${panel.y}" width="${panel.width}" height="${Math.round(design.radius * 0.22)}" rx="${Math.round(design.radius * 0.11)}" fill="${design.accentHex}"/>`);
    }
  } else {
    // Gradient scrim: editorial left-anchored on landscape, bottom-up otherwise;
    // side scrim for corporate surfaces. Uses the palette's own background tint.
    let x1 = "0", y1 = "0", x2 = "0", y2 = "0";
    if (design.surface === "editorial") {
      if (isRight) { x1 = "0"; x2 = "1"; y2 = "0"; } else { y1 = "0"; y2 = "1"; x2 = "0"; }
    } else if (isRight) { x1 = "0"; x2 = "1"; y2 = "0"; } else { y1 = "0"; y2 = "1"; }
    parts.push(
      `<defs><linearGradient id="${gradId}" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}">` +
        `<stop offset="0" stop-color="${design.bgHex}" stop-opacity="0.0"/>` +
        `<stop offset="0.32" stop-color="${design.bgHex}" stop-opacity="0.72"/>` +
        `<stop offset="1" stop-color="${design.bgHex}" stop-opacity="0.94"/>` +
        `</linearGradient></defs>`,
    );
    parts.push(`<rect x="${panel.x}" y="${panel.y}" width="${panel.width}" height="${panel.height}" fill="url(#${gradId})"/>`);
    // Accent rule: editorial uses a short rule above the brand; corporate keeps an edge bar.
    if (design.surface === "scrim-side") {
      if (isRight) parts.push(`<rect x="${panel.x}" y="${panel.y}" width="6" height="${panel.height}" fill="${design.accentHex}"/>`);
      else parts.push(`<rect x="${panel.x}" y="${panel.y}" width="${panel.width}" height="6" fill="${design.accentHex}"/>`);
    }
  }

  for (const box of boxes) {
    if (box.kind === "logo") {
      if (logoPng) {
        parts.push(`<image x="${box.x}" y="${box.y}" width="${box.width}" height="${box.height}" preserveAspectRatio="xMinYMid meet" href="${logoPng.dataUri}"/>`);
      }
      continue;
    }
    const font = box.kind === "businessName" || box.kind === "headline" ? design.brandFont : design.bodyFont;
    const weight = design.serifBrand && (box.kind === "businessName" || box.kind === "headline") ? "normal" : "bold";
    const ls = box.kind === "businessName" ? design.letterSpacingBrand : 0;
    if (box.kind === "cta") {
      const r = design.ctaShape === "pill" ? Math.round(box.height / 2) : design.ctaShape === "block" ? Math.round(design.radius * 0.4) : Math.round(design.radius * 0.7);
      if (design.ctaShape === "outline") {
        parts.push(`<rect x="${box.x}" y="${box.y}" width="${box.width}" height="${box.height}" rx="${r}" ry="${r}" fill="${design.bgHex}" fill-opacity="0.35" stroke="${design.accentHex}" stroke-width="${Math.max(2, Math.round(box.fontSize * 0.09))}"/>`);
      } else {
        parts.push(`<rect x="${box.x}" y="${box.y}" width="${box.width}" height="${box.height}" rx="${r}" ry="${r}" fill="${design.accentHex}"/>`);
      }
      const textW = estimateTextWidth(box.text, box.fontSize);
      const tx = box.align === "center" ? box.x + (box.width - textW) / 2 : box.x + box.fontSize * 0.75;
      const ty = box.y + box.height / 2 + box.fontSize * 0.36;
      const ctaFill = design.ctaShape === "outline" ? design.accentHex : design.ctaTextHex;
      parts.push(`<text x="${tx.toFixed(1)}" y="${ty.toFixed(1)}" font-family="${design.bodyFont}" font-weight="bold" font-size="${box.fontSize}" fill="${ctaFill}" letter-spacing="${design.letterSpacingBrand > 1 ? 1 : 0}">${esc(box.text)}</text>`);
      continue;
    }
    const lineHeight = Math.ceil(box.fontSize * 1.16);
    box.lines.forEach((line, i) => {
      const baseline = box.y + i * lineHeight + box.fontSize * 0.86;
      const lineW = estimateTextWidth(line, box.fontSize, ls);
      const x = box.align === "center" ? box.x + (box.width - lineW) / 2 : box.x;
      const fill = box.kind === "website" ? design.accentHex : design.textHex;
      const size = box.kind === "website" ? box.fontSize : box.fontSize;
      parts.push(`<text x="${x.toFixed(1)}" y="${baseline.toFixed(1)}" font-family="${font}" font-weight="${weight}" font-size="${size}" fill="${fill}" letter-spacing="${ls}">${esc(line)}</text>`);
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
  /**
   * Providers such as Gemini return their own approximate canvas (e.g.
   * 1376x768 when 1536x1024 was requested), so the background is fit-cropped
   * onto the requested canvas before the overlay is planned. Callers that
   * request an exact canvas (WaveSpeed) keep the strict dimension assertion.
   */
  normalizeBackground?: boolean;
  /** Adaptive design inputs (business intelligence + brief). */
  ctx?: StudioBusinessContext | null;
  prompt?: string;
  style?: string;
  language?: string;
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
  let width = meta.width ?? 0;
  let height = meta.height ?? 0;
  if (!width || !height) throw new StudioCompositionError("background_invalid", "The generated background has no dimensions.");
  let canvasBackground = background;
  if (params.expected && (params.expected.width !== width || params.expected.height !== height)) {
    if (!params.normalizeBackground) {
      throw new StudioCompositionError("background_dimensions", "The generated background dimensions do not match the requested canvas.");
    }
    try {
      canvasBackground = await sharp(background)
        .resize(params.expected.width, params.expected.height, { fit: "cover", position: "attention" })
        .jpeg({ quality: 95 })
        .toBuffer();
    } catch {
      throw new StudioCompositionError("background_invalid", "The generated background could not be fitted to the requested canvas.");
    }
    width = params.expected.width;
    height = params.expected.height;
  }

  const hasLogo = Boolean(spec.logoRequested && spec.logoUrl);
  const design = selectStudioDesign({
    ctx: params.ctx ?? null,
    prompt: params.prompt,
    style: params.style,
    businessName: spec.businessName,
    language: params.language,
  });
  const orientation = height > width * 1.15 ? "portrait" : width > height * 1.15 ? "landscape" : "square";
  const quietRegion = await chooseQuietRegion(canvasBackground, reservedRegionFor(orientation));
  const layout = planStudioOverlay(spec, { width, height }, hasLogo, design, quietRegion);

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
    composed = await sharp(canvasBackground)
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
