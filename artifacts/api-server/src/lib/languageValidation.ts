import type { OutputLanguage } from "./outputLanguage.js";

/**
 * Conservative output-language validation.
 *
 * We only reject content when there is strong evidence (multiple distinctive
 * function words / diacritics) that meaningful human-readable prose is written
 * in a different supported language. Proper nouns, acronyms, URLs, emails,
 * hashtags, code and short language-neutral labels carry no weight and cannot
 * trigger a false mismatch on their own.
 */

type BaseLanguage = "en" | "es" | "de" | "fr" | "pt";

const BASE_BY_CODE: Record<OutputLanguage, BaseLanguage> = {
  en: "en",
  "es-MX": "es",
  "de-DE": "de",
  "fr-FR": "fr",
  "pt-BR": "pt",
};

const CODE_BY_BASE: Record<BaseLanguage, string> = {
  en: "en",
  es: "es",
  de: "de",
  fr: "fr",
  pt: "pt",
};

const STOPWORDS: Record<BaseLanguage, string[]> = {
  en: "the and of to is are for with that this these those your you we our from have has will can not but what how why they their it its be been was were by on at as or an which when where who all more most then than so if about into over after before between through out up down".split(" "),
  es: "el la los las que y en para con por un una unos unas del se su sus es son al como más pero tus tu lo le este esta estos estas desde sin sobre también cuando donde qué cómo porqué usted ustedes nuestro nuestra nuestros nuestras".split(" "),
  de: "der die das den dem des und ist sind nicht mit für auf ein eine einen einem einer zu von sich werden wird sie wir ihr ihre ihren ihrem auch als bei aus oder aber wie was warum wenn dass diese dieser dieses können haben hat hatte".split(" "),
  fr: "le la les des et est sont pour avec dans une un du aux ce cette ces qui que quoi comment pourquoi sur par pas vous nous votre vos leur leurs au plus mais ou sans être avoir ont était sera peut doit".split(" "),
  pt: "o os as que em para com por uma um não do da dos das no na nos nas seu sua seus suas você vocês é são como mais mas ao aos à às também quando onde porque isto isso este esta estes estas pelo pela pelos pelas ser estar tem têm vai pode deve".split(" "),
};

function buildWeights(): Record<BaseLanguage, Map<string, number>> {
  const owners = new Map<string, Set<BaseLanguage>>();
  for (const lang of Object.keys(STOPWORDS) as BaseLanguage[]) {
    for (const word of STOPWORDS[lang]) {
      if (!owners.has(word)) owners.set(word, new Set());
      owners.get(word)!.add(lang);
    }
  }
  const out = { en: new Map(), es: new Map(), de: new Map(), fr: new Map(), pt: new Map() } as Record<BaseLanguage, Map<string, number>>;
  for (const lang of Object.keys(STOPWORDS) as BaseLanguage[]) {
    for (const word of STOPWORDS[lang]) {
      const count = owners.get(word)?.size ?? 1;
      out[lang].set(word, 1 / count);
    }
  }
  return out;
}

const WEIGHTS = buildWeights();

const DIACRITIC_RE: Record<BaseLanguage, RegExp> = {
  en: /[^\x00-\x7F]/g,
  es: /[ñ¿¡áíóúü]/gi,
  de: /[äöüß]/gi,
  fr: /[œçèêëàâîïôùûüÿ]/gi,
  pt: /[ãõçáéíóúâêôà]/gi,
};

const MACHINE_KEY_RE =
  /(^|[_-])(id|uuid|url|uri|slug|key|token|code|status|type|enum|intent|action|operation|provider|model|email|phone|hashtags?|handle|username|domain|website|link|href|src|mime|iso|locale|languagecode|timestamp|createdat|updatedat|date|dayoffset|platform|format|aspectratio|resolution|voice|renderstatus|videourl|imageurl|audiourl|icon|color|hex|css|class|selector|schema|jsonschema)([_-]|$)/i;
const CAMEL_MACHINE_RE = /(Id|Url|Uri|Key|Code|Token|Slug|Json|Css|Hex)$/;
const PROMPT_KEY_RE = /(imagePrompt|negativePrompt|videoPrompt|klingPrompt|cameraPrompt|renderPrompt|styleTag|seed|visualPrompt|soundDesign|musicPrompt|technicalPrompt|htmlSnippet|jsonLd|xmlSnippet|scriptTag|htmlOutput)/i;

const URL_OR_MACHINE_VALUE_RE =
  /^(?:https?:\/\/|mailto:|tel:|www\.)|^[^\s@]+@[^\s@]+\.[^\s@]+$|^#[\w-]+$|^\{\{.*\}\}$|^\$\{.*\}$|^[A-Z0-9_:-]{2,}$/;

function shouldSkipKey(key: string | null): boolean {
  if (!key) return false;
  if (PROMPT_KEY_RE.test(key)) return true;
  if (MACHINE_KEY_RE.test(key)) return true;
  if (CAMEL_MACHINE_RE.test(key)) return true;
  return false;
}

/** Extract only meaningful, customer-facing human text values from JSON. */
export function collectHumanTextValues(data: unknown, parentKey: string | null = null, depth = 0): string[] {
  if (depth > 12 || data === null || data === undefined) return [];
  if (typeof data === "string") {
    if (shouldSkipKey(parentKey)) return [];
    // Some generators return nested plans as JSON-encoded strings
    // (cinematicPlan, storyboard, schema). Parse them so machine keys are not
    // counted as human prose and only customer-facing values are validated.
    const trimmed = data.trim();
    if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === "object") {
          return collectHumanTextValues(parsed, parentKey, depth + 1);
        }
      } catch {
        // Not valid JSON; treat as ordinary text.
      }
    }
    const cleaned = data
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/https?:\/\/\S+/gi, " ")
      .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!cleaned || URL_OR_MACHINE_VALUE_RE.test(cleaned)) return [];
    // Pure numbers, symbols, emoji, dates and single tokens cannot establish a language.
    const words = cleaned.match(/[A-Za-zÀ-ÖØ-öø-ÿĀ-ž']+/g) ?? [];
    if (words.length < 2) return [];
    return [cleaned];
  }
  if (Array.isArray(data)) {
    return data.flatMap((item) => collectHumanTextValues(item, parentKey, depth + 1));
  }
  if (typeof data === "object") {
    const out: string[] = [];
    for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
      if (shouldSkipKey(k)) continue;
      out.push(...collectHumanTextValues(v, k, depth + 1));
    }
    return out;
  }
  return [];
}

function scoreText(text: string): { scores: Record<BaseLanguage, number>; words: number } {
  const scores: Record<BaseLanguage, number> = { en: 0, es: 0, de: 0, fr: 0, pt: 0 };
  const normalized = text.replace(/['']/g, "'");
  const rawWords = normalized.match(/[A-Za-zÀ-ÖØ-öø-ÿĀ-ž]+/g) ?? [];
  const words = rawWords.map((w) => w.toLowerCase()).filter((w) => w.length >= 2);
  for (const word of words) {
    for (const lang of Object.keys(WEIGHTS) as BaseLanguage[]) {
      const weight = WEIGHTS[lang].get(word);
      if (weight) scores[lang] += weight;
    }
  }
  // Diacritics are a weaker secondary signal; they never override function words.
  for (const lang of ["es", "de", "fr", "pt"] as BaseLanguage[]) {
    const matches = text.match(DIACRITIC_RE[lang])?.length ?? 0;
    scores[lang] += Math.min(matches, 6) * 0.35;
  }
  return { scores, words: words.length };
}

export interface LanguageValidationResult {
  ok: boolean;
  detected: string | null;
  requested: OutputLanguage;
  totalWords: number;
  scores: Record<BaseLanguage, number>;
}

export function validateTextLanguage(text: string, requested: OutputLanguage): LanguageValidationResult {
  const target = BASE_BY_CODE[requested];
  const { scores, words } = scoreText(text);
  const detected = decideMismatch(scores, words, target);
  return {
    ok: detected === null,
    detected: detected ? CODE_BY_BASE[detected] : null,
    requested,
    totalWords: words,
    scores,
  };
}

export function validateJsonLanguage(data: unknown, requested: OutputLanguage): LanguageValidationResult {
  const values = collectHumanTextValues(data);
  const joined = values.join("\n");
  return validateTextLanguage(joined, requested);
}

function decideMismatch(
  scores: Record<BaseLanguage, number>,
  totalWords: number,
  target: BaseLanguage,
): BaseLanguage | null {
  // Proper nouns / short labels / technical strings: not enough evidence.
  if (totalWords < 8) return null;

  const langs = Object.keys(scores) as BaseLanguage[];
  let best: BaseLanguage = target;
  for (const lang of langs) {
    if (scores[lang] > scores[best]) best = lang;
  }
  const bestScore = scores[best];
  const targetScore = scores[target];
  if (bestScore < 2.5) return null;

  const ratio = bestScore / Math.max(1, totalWords);
  if (best === target) return null;

  // Strong, unambiguous signal in a different language while target-language
  // function words are comparatively absent.
  if (bestScore - targetScore >= 2 && bestScore >= targetScore * 1.7 && ratio >= 0.08) {
    return best;
  }
  return null;
}

export const __testing = { scoreText, decideMismatch };

/**
 * Best-effort detection of the dominant supported language in authored text.
 * Used to preserve an item's language when regenerating it after the project's
 * default language has changed. Returns null when there is not enough signal.
 */
export function detectOutputLanguageFromText(text: string): OutputLanguage | null {
  if (!text || text.trim().length === 0) return null;
  const { scores, words } = scoreText(text);
  if (words < 6) return null;
  const langs = Object.keys(scores) as BaseLanguage[];
  let best: BaseLanguage = "en";
  for (const lang of langs) {
    if (scores[lang] > scores[best]) best = lang;
  }
  if (scores[best] < 1.5) return null;
  switch (best) {
    case "es": return "es-MX";
    case "de": return "de-DE";
    case "fr": return "fr-FR";
    case "pt": return "pt-BR";
    default: return "en";
  }
}
