import { eq } from "drizzle-orm";
import { db, projectsTable } from "@workspace/db";
import { getGenerationContext } from "./generationContext.js";

/** The five output languages currently offered by the platform UI. */
export type OutputLanguage = "en" | "es-MX" | "de-DE" | "fr-FR" | "pt-BR";

export const SUPPORTED_OUTPUT_LANGUAGES: OutputLanguage[] = ["en", "es-MX", "de-DE", "fr-FR", "pt-BR"];

/** Explicit, customer-safe error when a caller requests an unknown language. */
export class UnsupportedOutputLanguageError extends Error {
  constructor(raw: unknown) {
    super(
      `Unsupported output language "${String(raw)}". Choose one of: ${SUPPORTED_OUTPUT_LANGUAGES.join(", ")}.`,
    );
    this.name = "UnsupportedOutputLanguageError";
  }
}

/** Explicit error when a language was resolved but has no localization profile. */
export class OutputLanguageProfileMissingError extends Error {
  constructor(code: OutputLanguage) {
    super(`Localization profile is missing for ${code}. The request was not sent in English instead.`);
    this.name = "OutputLanguageProfileMissingError";
  }
}

/** The model kept producing a different language after one corrective retry. */
export class OutputLanguageMismatchError extends Error {
  constructor(requested: OutputLanguage, detected: string | null) {
    const messages: Record<OutputLanguage, string> = {
      en: `Generated content did not match the requested output language (${requested}${detected ? `; detected ${detected}` : ""}). Please retry or choose a supported language.`,
      "es-MX": `El contenido generado no coincidió con el idioma de salida solicitado (${requested}${detected ? `; se detectó ${detected}` : ""}). Inténtalo de nuevo o elige un idioma compatible.`,
      "de-DE": `Der generierte Inhalt entsprach nicht der angeforderten Ausgabesprache (${requested}${detected ? `; erkannt: ${detected}` : ""}). Bitte versuchen Sie es erneut oder wählen Sie eine unterstützte Sprache.`,
      "fr-FR": `Le contenu généré ne correspondait pas à la langue de sortie demandée (${requested}${detected ? ` ; langue détectée : ${detected}` : ""}). Réessayez ou choisissez une langue prise en charge.`,
      "pt-BR": `O conteúdo gerado não correspondeu ao idioma de saída solicitado (${requested}${detected ? `; detectado: ${detected}` : ""}). Tente novamente ou escolha um idioma compatível.`,
    };
    super(
      messages[requested],
    );
    this.name = "OutputLanguageMismatchError";
  }
}

const ALIASES: Record<string, OutputLanguage> = {
  "": "en",
  en: "en",
  "en-us": "en",
  "en-gb": "en",
  "en-ca": "en",
  "en-ng": "en",
  "es-mx": "es-MX",
  es: "es-MX",
  "de-de": "de-DE",
  de: "de-DE",
  "fr-fr": "fr-FR",
  fr: "fr-FR",
  "pt-br": "pt-BR",
  pt: "pt-BR",
  "pt-pt": "pt-BR",
};

/** Returns the canonical language code, or undefined when the input is unsupported. */
export function normalizeOutputLanguage(raw: unknown): OutputLanguage | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw !== "string") return undefined;
  const key = raw.trim().toLowerCase();
  return ALIASES[key];
}

export interface OutputLanguageInfo {
  code: OutputLanguage;
  /** Language name used in provider instructions. */
  name: string;
  /** Regional variety guidance. */
  guidance: string;
  /** Neutral, offer-free fallback CTA when a CTA is requested without wording. */
  defaultCta: string;
}

const LANGUAGES: Record<OutputLanguage, OutputLanguageInfo> = {
  en: {
    code: "en",
    name: "English",
    guidance: "Use clear international English. Do not introduce slang or regional idioms unless the brand voice calls for them.",
    defaultCta: "Learn More",
  },
  "es-MX": {
    code: "es-MX",
    name: "Spanish (Mexico)",
    guidance:
      "Write in natural Mexican Spanish as used in Mexico (not Spain): use 'tú', Mexican vocabulary (e.g. 'celular', 'computadora', 'ahorita' only informally), and Mexican spelling/number conventions. Avoid 'vosotros', 'ordenador' and peninsular idioms.",
    defaultCta: "Conoce Más",
  },
  "de-DE": {
    code: "de-DE",
    name: "German (Germany)",
    guidance:
      "Write in standard German as used in Germany (not Austrian or Swiss variants): 'Sie' form by default unless the brand voice is informal ('du'), German spelling (ß where standard) and German number/date formatting (e.g. 1.234,56 €).",
    defaultCta: "Mehr Erfahren",
  },
  "fr-FR": {
    code: "fr-FR",
    name: "French (France)",
    guidance:
      "Write in standard French as used in France: French typographic conventions (spaces before : ; ! ?), formal 'vous' by default unless the brand voice is informal ('tu'), French number/date formatting (e.g. 1 234,56 €).",
    defaultCta: "En Savoir Plus",
  },
  "pt-BR": {
    code: "pt-BR",
    name: "Portuguese (Brazil)",
    guidance:
      "Write in Brazilian Portuguese as used in Brazil (not European Portuguese): Brazilian vocabulary and grammar (e.g. 'celular', 'você', gerund constructions like 'está fazendo'), Brazilian spelling and number/date formatting (e.g. R$ 1.234,56).",
    defaultCta: "Saiba Mais",
  },
};

export function languageInfo(code: OutputLanguage): OutputLanguageInfo {
  return LANGUAGES[code];
}

/**
 * Provider-bound directive appended to generation system prompts. Only emitted
 * for non-English languages so existing English behaviour (and token counts)
 * stay unchanged. Preserves authoritative business facts and customer-quoted
 * wording, and keeps output language independent from geographic targeting.
 */
export function outputLanguageDirective(code: OutputLanguage): string {
  if (code === "en") return "";
  const info = LANGUAGES[code];
  return (
    `\n\nOUTPUT LANGUAGE (NON-NEGOTIABLE): Produce ALL customer-facing generated content in ${info.name} (${code}). ${info.guidance}\n` +
    `- This overrides any English wording, examples or field descriptions in this prompt. JSON property names, enum values, machine-readable identifiers, API parameters, internal keys, URLs and email addresses stay exactly as specified in English - never translate or rename them.\n` +
    `- Preserve exactly (do not translate, transliterate or alter): business names, brand/trademark names, website URLs and domains, product names, personal names, quoted customer-supplied wording, source quotations, verified numbers/units and explicit dates.\n` +
    `- Output language is NOT a market assumption: do not infer the business's location, competitors, currency or customer base from the selected language; keep them grounded in the actual business evidence supplied.\n` +
    `- Preserve factual grounding during localization: never introduce facts, claims, offers, guarantees or statistics that are not in the supplied context, and never invent or silently convert currencies/prices into another currency. Keep source currencies/units intact unless an authoritative conversion was supplied.\n` +
    `- Do not mix English sentences or English marketing clichés into the output. Never silently fall back to English.`
  );
}

export function appendOutputLanguage(systemPrompt: string, code: OutputLanguage): string {
  const directive = outputLanguageDirective(code);
  if (!directive) return systemPrompt;
  if (systemPrompt.includes("OUTPUT LANGUAGE (NON-NEGOTIABLE)")) return systemPrompt;
  return `${systemPrompt}${directive}`;
}

/** DB lookup used by the central resolver. */
export async function resolveProjectOutputLanguage(projectId: number | null | undefined): Promise<OutputLanguage> {
  if (!projectId) return "en";
  const [row] = await db
    .select({ outputLanguage: projectsTable.outputLanguage, detectedLocale: projectsTable.detectedLocale })
    .from(projectsTable)
    .where(eq(projectsTable.id, projectId));
  if (!row) return "en";
  const explicit = normalizeOutputLanguage(row.outputLanguage);
  if (explicit && row.outputLanguage) return explicit;
  // Backward compatibility with existing projects: a previously detected
  // supported locale continues to act as the project's language until the
  // customer sets an explicit preference.
  const legacy = normalizeOutputLanguage(row.detectedLocale);
  if (legacy && row.detectedLocale) return legacy;
  return "en";
}

/**
 * Effective language for a generation call: an explicit per-request override
 * wins (without altering the persistent preference); otherwise the project's
 * persistent language is used; otherwise English.
 */
export async function resolveEffectiveOutputLanguage(
  explicitOverride?: unknown,
  projectId?: number | null,
): Promise<OutputLanguage> {
  if (typeof explicitOverride === "string" && explicitOverride.trim() !== "") {
    const override = normalizeOutputLanguage(explicitOverride);
    if (!override) throw new UnsupportedOutputLanguageError(explicitOverride);
    return override;
  }
  const ctx = getGenerationContext();
  return resolveProjectOutputLanguage(projectId ?? ctx?.projectId ?? null);
}

/** TTS locale codes offered by Google Cloud TTS for our five output languages. */
export type NarrationLocale = "en-CA" | "fr-CA" | "es-MX" | "de-DE" | "fr-FR" | "pt-BR";

export function narrationLocaleForLanguage(code: OutputLanguage): NarrationLocale {
  switch (code) {
    case "es-MX":
      return "es-MX";
    case "de-DE":
      return "de-DE";
    case "fr-FR":
      return "fr-FR";
    case "pt-BR":
      return "pt-BR";
    case "en":
    default:
      return "en-CA";
  }
}

/**
 * Resolve the language for a persisted video. A video's own saved output
 * language snapshot wins; otherwise the project's current language applies.
 */
export async function resolveVideoOutputLanguage(video: {
  projectId?: number | null;
  outputLanguage?: string | null;
}): Promise<OutputLanguage> {
  return resolveEffectiveOutputLanguage(video.outputLanguage ?? undefined, video.projectId ?? null);
}
