import type { GroundingContext } from "./projectContext.js";
import { languageInfo, type OutputLanguage } from "./outputLanguage.js";

/**
 * Business context used by Creative Image Studio. A full GroundingContext is
 * assignable; when the project's analysis has not completed yet, the route
 * still supplies the authoritative project identity (name, website, logo,
 * description) so Studio never loses business grounding.
 */
export interface StudioBusinessContext {
  project: {
    name: string;
    websiteUrl?: string | null;
    logoUrl?: string | null;
    description?: string | null;
  };
  analysis?: {
    industry?: string | null;
    products?: string | null;
    services?: string | null;
    uniqueValueProposition?: string | null;
    targetCustomers?: string | null;
    targetMarkets?: string | null;
    operatingLocations?: string | null;
    brandVoice?: string | null;
    brandPositioning?: string | null;
    customerBenefits?: string | null;
    businessSummary?: string | null;
  } | null;
  strategy?: {
    positioningStatement?: string | null;
    messagingFramework?: string | null;
  } | null;
  personas?: Array<{ name?: string | null; occupation?: string | null }>;
  competitors?: unknown[];
}

export type StudioOrientation = "landscape" | "portrait" | "square";
export type ReservedRegion = "right" | "bottom";

const STYLE_PREFIX: Record<string, string> = {
  photorealistic: "Photorealistic professional marketing photograph",
  illustration: "Clean modern digital illustration",
  "3d": "3D render, professional product visualization",
  minimal: "Minimalist flat design marketing graphic",
  cinematic: "Cinematic marketing shot, dramatic lighting",
};

export function normalizeStudioOrientation(raw: unknown): StudioOrientation {
  return raw === "portrait" || raw === "square" || raw === "landscape" ? raw : "landscape";
}

export function studioStylePrefix(style: string): string {
  return STYLE_PREFIX[style] ?? "Professional marketing image";
}

export interface StudioCanvasSpec {
  width: number;
  height: number;
  orientation: StudioOrientation;
}

/** Pixel canvas for deterministic composition. Trial (WaveSpeed) canvases stay
 * at or below one megapixel so the approved $0.003 FLUX Schnell unit-cost
 * assumption continues to hold. Paid (Gemini) canvases match the imageConfig sizes. */
export function studioCanvasFor(orientation: StudioOrientation, plan: "trial" | "paid"): StudioCanvasSpec {
  if (plan === "trial") {
    if (orientation === "portrait") return { width: 648, height: 1152, orientation };
    if (orientation === "square") return { width: 1024, height: 1024, orientation };
    return { width: 1152, height: 648, orientation };
  }
  if (orientation === "portrait") return { width: 1024, height: 1536, orientation };
  if (orientation === "square") return { width: 1024, height: 1024, orientation };
  return { width: 1536, height: 1024, orientation };
}

/** WaveSpeed size parameter ("W*H") matching the studio canvas. */
export function wavespeedSizeFor(canvas: StudioCanvasSpec): string {
  return `${canvas.width}*${canvas.height}`;
}

/** Gemini imageConfig pixel size matching the studio canvas. */
export function geminiSizeFor(orientation: StudioOrientation): "1024x1024" | "1536x1024" | "1024x1536" {
  if (orientation === "portrait") return "1024x1536";
  if (orientation === "square") return "1024x1024";
  return "1536x1024";
}

export function reservedRegionFor(orientation: StudioOrientation): ReservedRegion {
  return orientation === "landscape" ? "right" : "bottom";
}

function clean(value: string | null | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

/** Compact, authoritative business context rendered for image prompts. */
export function renderStudioGrounding(ctx: StudioBusinessContext): string {
  const { project, strategy } = ctx;
  const analysis = ctx.analysis ?? {};
  const personas = ctx.personas ?? [];
  const lines: string[] = [];
  lines.push(`- Business name: ${clean(project.name)}`);
  if (clean(project.websiteUrl)) lines.push(`- Website: ${clean(project.websiteUrl)}`);
  const add = (label: string, value: string | null | undefined) => {
    const v = clean(value);
    if (v) lines.push(`- ${label}: ${v.length > 320 ? `${v.slice(0, 317)}...` : v}`);
  };
  add("Industry", analysis.industry);
  add("Products", analysis.products);
  add("Services", analysis.services);
  add("Unique value proposition", analysis.uniqueValueProposition);
  add("Target customers", analysis.targetCustomers);
  add("Target market / geography", analysis.targetMarkets);
  add("Operating locations", analysis.operatingLocations);
  add("Brand voice", analysis.brandVoice);
  add("Brand positioning", analysis.brandPositioning);
  add("Customer benefits", analysis.customerBenefits);
  if (strategy) {
    add("Positioning statement", strategy.positioningStatement);
    add("Messaging framework", strategy.messagingFramework);
  }
  if (personas.length > 0) {
    const p = personas
      .slice(0, 3)
      .map((x) => `${clean(x.name)}${clean(x.occupation) ? ` (${clean(x.occupation)})` : ""}`)
      .join("; ");
    if (p) lines.push(`- Customer personas: ${p}`);
  }
  if (clean(project.description)) add("Business description", project.description);
  return lines.join("\n");
}

export interface BuildStudioPromptParams {
  userPrompt?: string;
  style: string;
  orientation: StudioOrientation;
  ctx: StudioBusinessContext | null;
  /** Set when Layer B will compose critical commercial text onto the image. */
  reservedRegion?: ReservedRegion | null;
  /** Persistent project output language (creative direction + auto copy). */
  outputLanguage?: OutputLanguage;
}

/**
 * Builds the provider-bound prompt for Creative Image Studio. This is separate
 * from `buildSocialImagePrompt()` (social-feed posts keep their editorial
 * photo template, including the no-text rule).
 *
 * Explicit customer instructions come first and are never contradicted; the
 * existing project intelligence is supplied as authoritative business facts.
 */
export function buildStudioPrompt(params: BuildStudioPromptParams): string {
  const styleLine = studioStylePrefix(params.style);
  const aspect =
    params.orientation === "portrait"
      ? "portrait (9:16 vertical)"
      : params.orientation === "square"
        ? "square (1:1)"
        : "landscape (16:9 horizontal)";
  const sections: string[] = [];

  const brief = clean(params.userPrompt);
  if (brief) {
    sections.push(
      [
        "Creative brief (highest priority - follow these instructions exactly, including any requested text, branding, calls to action and website addresses):",
        brief,
      ].join("\n"),
    );
  } else if (params.ctx) {
    const ctx = params.ctx;
    const a = ctx.analysis ?? {};
    const facts = [
      clean(a.uniqueValueProposition) || clean(a.industry) || clean(a.businessSummary),
      clean(a.targetCustomers) ? `aimed at ${clean(a.targetCustomers)}` : "",
    ]
      .filter(Boolean)
      .join(", ");
    sections.push(
      [
        "Creative brief (no custom brief supplied - create a marketing visual from the business context below):",
        `A ${styleLine.toLowerCase()} for ${clean(ctx.project.name)}${facts ? ` - ${facts}` : ""}.`,
      ].join("\n"),
    );
  } else {
    sections.push(`Creative brief:\nA ${styleLine.toLowerCase()} suitable for marketing.`);
  }

  sections.push(`Style direction: ${styleLine}. Aspect ratio: ${aspect}.`);

  if (params.ctx) {
    sections.push(
      [
        "Business context (authoritative facts about this business - use them whenever the brief refers to the business, its audience, products, market or brand):",
        renderStudioGrounding(params.ctx),
      ].join("\n"),
    );
  }

  const language = params.outputLanguage ?? "en";
  if (language !== "en") {
    const info = languageInfo(language);
    sections.push(
      [
        `Language requirement: ${info.name} (${language}).`,
        `- ${info.guidance}`,
        "- Any automatically written copy in the creative direction (headlines, captions, calls to action, infographic labels) must be in this language.",
        "- Reproduce business names, trademarks, website URLs and any customer-quoted wording exactly as supplied - never translate or alter them even if they differ from the selected language.",
      ].join("\n"),
    );
  }

  const rules = [
    "Rules:",
    "- Follow the creative brief exactly. The customer's explicit instructions take precedence over any inferred stylistic preference.",
    "- Never change, auto-correct, translate, abbreviate or replace a business name, website address, call to action or promotional wording requested in the brief.",
    "- Do not invent discounts, free offers, guarantees, statistics, testimonials, awards or product capabilities that are not stated in the brief or business context.",
    "- Produce a polished, commercially usable visual with professional lighting, composition and detail.",
  ];
  sections.push(rules.join("\n"));

  if (params.reservedRegion) {
    const regionText =
      params.reservedRegion === "right"
        ? "the right-hand side of the frame (roughly the rightmost 40%)"
        : "the bottom band of the frame (roughly the bottom third)";
    sections.push(
      [
        "Composition requirement for commercial text:",
        `- Keep ${regionText} calm, simple and uncluttered (smooth negative space or soft gradient) so graphic text can be composited there afterwards.`,
        "- Do NOT render any text, letters, numbers, words, headlines, badges, buttons, URLs, logos, watermarks or UI elements anywhere in the image. All commercial text and branding will be composed deterministically as a separate layer.",
      ].join("\n"),
    );
  }

  return sections.join("\n\n");
}

/**
 * Art-directed prompt used by the paid image path (Gemini image models render
 * typography well). Unlike the deterministic-overlay prompt, this asks the
 * model to set the commercial copy INTO the artwork as designed typography -
 * the way the pre-`f3166f2` creative pipeline worked and the way the approved
 * reference creatives look. Never a plain white text box.
 */
export interface StudioArtDirectionCopy {
  businessName?: string;
  headline?: string;
  benefits?: string[];
  cta?: string;
  website?: string;
}

export interface BuildStudioArtDirectionPromptParams extends BuildStudioPromptParams {
  copy: StudioArtDirectionCopy;
}

export function buildStudioArtDirectionPrompt(params: BuildStudioArtDirectionPromptParams): string {
  const styleLine = studioStylePrefix(params.style);
  const aspect =
    params.orientation === "portrait"
      ? "portrait (9:16 vertical)"
      : params.orientation === "square"
        ? "square (1:1)"
        : "landscape (16:9 horizontal)";
  const sections: string[] = [];
  const brief = clean(params.userPrompt);

  if (brief) {
    sections.push(
      [
        "Creative brief (highest priority - follow these instructions exactly):",
        brief,
      ].join("\n"),
    );
  } else if (params.ctx) {
    const a = params.ctx.analysis ?? {};
    const facts = [
      clean(a.uniqueValueProposition) || clean(a.industry) || clean(a.businessSummary),
      clean(a.targetCustomers) ? `aimed at ${clean(a.targetCustomers)}` : "",
    ].filter(Boolean).join(", ");
    sections.push(
      [
        "Creative brief (no custom brief supplied - create a finished marketing key visual from the business context below):",
        `A ${styleLine.toLowerCase()} advertisement for ${clean(params.ctx.project.name)}${facts ? ` - ${facts}` : ""}.`,
      ].join("\n"),
    );
  } else {
    sections.push(`Creative brief:\nA ${styleLine.toLowerCase()} suitable for marketing.`);
  }

  sections.push(`Style direction: ${styleLine}. Aspect ratio: ${aspect}.`);

  if (params.ctx) {
    sections.push(
      [
        "Business context (authoritative facts about this business - never contradict them):",
        renderStudioGrounding(params.ctx),
      ].join("\n"),
    );
  }

  const language = params.outputLanguage ?? "en";
  if (language !== "en") {
    const info = languageInfo(language);
    sections.push(
      [
        `Language requirement: ${info.name} (${language}).`,
        `- ${info.guidance}`,
        "- All automatically written copy must be in this language. Reproduce business names, trademarks, website addresses and any customer-supplied wording exactly.",
      ].join("\n"),
    );
  }

  const c = params.copy;
  const copyLines: string[] = [];
  if (clean(c.businessName)) copyLines.push(`- Brand wordmark: "${clean(c.businessName)}"`);
  if (clean(c.headline)) copyLines.push(`- Headline: "${clean(c.headline)}"`);
  for (const b of c.benefits ?? []) {
    if (clean(b)) copyLines.push(`- Short benefit label: "${clean(b)}"`);
  }
  if (clean(c.cta)) copyLines.push(`- Call-to-action button label: "${clean(c.cta)}"`);
  if (clean(c.website)) copyLines.push(`- Website address: "${clean(c.website)}"`);

  if (copyLines.length > 0) sections.push(
    [
      "Typographic art direction (render this copy INTO the artwork as designed typography - not as a separate panel):",
      ...copyLines,
      "",
      "How to compose it like a senior art director:",
      "- Set the copy directly into the composition with a clear hierarchy (wordmark, headline, small uppercase benefit labels, CTA pill, small website line) using the palette, lighting and textures of the scene so the lettering feels designed as part of the picture.",
      "- Prefer short, punchy typography set over naturally quiet areas of the image, soft gradient falloff if any is needed for legibility, tight tracking on headlines, confident weight contrast.",
      "- Do NOT place a solid white rectangle, white card panel, opaque color box, sticker or banner behind the text. Do NOT darken the whole image with heavy overlays. No generic template look, no repeated layout.",
      "- Keep the main subject (person, product, scene) fully visible and unobstructed; place the type beside or around it, never across faces or products.",
      "- Vary composition: benefit labels may be numbered or stacked, the CTA becomes a pill or underline depending on the style, and the website sits in a quiet corner.",
      "- Render every line above exactly as written; do not translate, correct, abbreviate or invent extra words, statistics, badges, discounts or claims.",
    ].join("\n"),
  );

  sections.push(
    [
      "Rules:",
      "- Follow the creative brief exactly; customer instructions win over stylistic preference.",
      "- Never invent discounts, offers, guarantees, statistics, testimonials or awards that are not stated in the brief or business context.",
      "- Produce a polished, commercially usable visual: professional lighting, composition, detail and typography.",
      "- The lettering must be clean, spelled correctly and fully legible at a glance.",
    ].join("\n"),
  );

  return sections.join("\n\n");
}
