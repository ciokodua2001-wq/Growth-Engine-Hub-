import { readFileSync, existsSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

// ── Types ─────────────────────────────────────────────────────────────────────

export interface SlangEntry {
  term: string;
  meaning: string;
  usage: string;
}

export interface LocaleProfile {
  language_name: string;
  regional_nuance: {
    tone: string;
    cultural_values: string[];
    taboos: string[];
    motivators: string[];
  };
  slang_and_idioms: SlangEntry[];
  seo_behavior: {
    search_engine: string;
    keyword_style: string;
    preferred_query_patterns: string[];
    local_signals: string;
    meta_title_style: string;
    meta_description_style: string;
    content_length_preference: string;
  };
  formatting: {
    date_format: string;
    time_format: string;
    currency: string;
    number_separators: string;
    punctuation_style: string;
    address_order: string;
    reading_direction: string;
    preferred_cta_verbs: string[];
    formal_register: string;
  };
}

export type LocaleCode = "es-MX" | "de-DE" | "fr-FR" | "pt-BR" | "en-NG";

// ── Profile loader ─────────────────────────────────────────────────────────────

// Resolve the profile file from every realistic runtime layout: repo root,
// api-server dev/test root, bundled dist/, and compiled lib/ locations. Never
// silently treat a missing profiles file as "no localization needed" - that
// previously let non-English generation fall back to English.
const moduleDir = dirname(fileURLToPath(import.meta.url));
const PROFILE_CANDIDATES = [
  resolve(process.cwd(), "artifacts/api-server/config/localizationProfiles.json"),
  resolve(process.cwd(), "config/localizationProfiles.json"),
  resolve(moduleDir, "../config/localizationProfiles.json"),
  resolve(moduleDir, "../../config/localizationProfiles.json"),
  resolve(moduleDir, "../../../artifacts/api-server/config/localizationProfiles.json"),
  resolve(moduleDir, "../../../../artifacts/api-server/config/localizationProfiles.json"),
];
const PROFILES_PATH = PROFILE_CANDIDATES.find((p) => existsSync(p)) ?? null;

let _cache: Record<string, LocaleProfile> | null = null;

function loadProfiles(): Record<string, LocaleProfile> {
  if (_cache) return _cache;
  if (!PROFILES_PATH) {
    throw new Error(
      `Localization profiles not found. Checked: ${PROFILE_CANDIDATES.join(", ")}. ` +
        "Non-English generation is blocked rather than silently falling back to English.",
    );
  }
  const raw = readFileSync(PROFILES_PATH, "utf-8");
  _cache = JSON.parse(raw) as Record<string, LocaleProfile>;
  return _cache;
}

/**
 * Returns the locale profile for the given BCP-47 locale code, or null if the
 * locale is not found in localizationProfiles.json.
 */
export function getLocaleProfile(locale: string): LocaleProfile | null {
  const profiles = loadProfiles();
  return profiles[locale] ?? null;
}

/**
 * Returns all supported locale codes from the profiles file.
 */
export function getSupportedLocales(): string[] {
  return Object.keys(loadProfiles());
}

// ── Copywriting formula overrides per locale ───────────────────────────────────

const COPYWRITING_FORMULA_OVERRIDES: Record<string, string> = {
  "es-MX": `Replace English ad frameworks (AIDA, PAS) with the Mexican copywriting pattern:
  "Conexión familiar → Problema compartido → Solución con orgullo → ¡Ora, actúa!"
  Lead with community or family resonance BEFORE introducing the product. The emotional
  connection must come first; the pitch follows. CTAs should feel like an invitation from
  a trusted friend, not a command from a brand.`,

  "de-DE": `Replace English ad frameworks (AIDA, PAS) with the German decision pattern:
  "Behauptung → Beweis → Messbares Ergebnis → Handlungsaufforderung"
  (Claim → Verifiable Proof → Measurable Result → Call to Action)
  Germans decide with data and logic, not emotional appeals. Lead with a specific,
  provable claim. Back it with a concrete proof point (certification, test result,
  number). State the measurable outcome. Only then invite action. Superlatives without
  proof are lies - omit them entirely.`,

  "fr-FR": `Replace English ad frameworks (AIDA, PAS) with the French persuasion pattern:
  "Observation raffinée → Argument élégant → Bénéfice implicite → Invitation subtile"
  (Refined Observation → Elegant Argument → Implied Benefit → Subtle Invitation)
  French copy makes the reader feel intelligent for recognising the product's value - it
  does not shout at them. The CTA is an invitation, not a command. Wit and understatement
  outperform enthusiasm. Never explain the joke. Never oversell.`,

  "pt-BR": `Replace English ad frameworks (AIDA, PAS) with the Brazilian copy pattern:
  "Conexão → Sonho compartilhado → Solução como caminho → Urgência festiva"
  (Connection → Shared Dream → Solution as Path → Celebratory Urgency)
  Brazilian copy leads with warmth and shared aspiration - the audience must feel seen
  and celebrated before the product appears. Energy and enthusiasm are expected; cold
  professionalism reads as distrust. Always mention parcelamento (instalment options)
  in e-commerce contexts. Urgency should feel like excitement, not pressure.`,

  "pcm": `Write in Nigerian Pidgin (Naijá), the informal creole spoken across Nigeria, but keep it broadly intelligible and respectful (avoid niche slang). Pattern: "Gree the problem → Show say you sabi → Better life → Do am now" (Acknowledge the problem → prove you understand → the better outcome → act now). Keep the rhythm conversational and upbeat. Use Pidgin for the spoken/voice layer or youth/consumer brands; default to en-NG for formal B2B. Keep prices/claims factual (₦, 'aprox.' where converted). NOTE: natural SPOKEN Pidgin delivery is not yet verified - do not claim authentic spoken Pidgin without fluent-speaker review.`,

  "en-NG": `Replace English ad frameworks (AIDA, PAS) with a Nigerian persuasion pattern:
  "Recognition → Proof & Trust → Aspiration → Clear Next Step"
  Nigerian audiences are marketing-savvy and wary of scams - establish legitimacy and
  trust early (proof points, guarantees, delivery terms, "Pay on delivery" where
  applicable). Speak to aspiration and upward mobility, never pity. CTAs must be direct
  and action-oriented (Shop now, Order now, Chat on WhatsApp). Default to clear standard
  Nigerian English; use slang only for youth-focused brands.`,
};

const DEFAULT_FORMULA_GUIDANCE = `Apply standard persuasion frameworks appropriate to the content type
  (AIDA for ads, PAS for problem-solution content, storytelling for brand copy).`;

// ── Unit & currency conversion rules per locale ────────────────────────────────

const UNIT_CONVERSION_RULES: Record<string, string> = {
  "es-MX": `If the source content references USD prices, imperial units, or US-centric measurements,
  convert them automatically using these rules - do NOT leave US-centric figures in the output:
  * USD ($) → Pesos mexicanos (MXN). Format: "$X,XXX MXN" or "MX$X,XXX". Approx rate: $1 USD ≈ $17 MXN.
  * Miles → kilómetros (km). Multiply by 1.609. Example: 60 miles → 97 km.
  * Inches → centímetros (cm). Multiply by 2.54. Example: 6 inches → 15 cm.
  * Feet → metros (m). Multiply by 0.305. Example: 6 ft → 1.83 m.
  * Pounds (weight) → kilogramos (kg). Multiply by 0.453. Example: 10 lbs → 4.5 kg.
  * Fahrenheit → Celsius. Formula: (°F − 32) × 5/9. Example: 72°F → 22°C.
  * Fluid ounces → mililitros (ml). Multiply by 29.57. Example: 8 fl oz → 237 ml.
  * Gallons → litros (L). Multiply by 3.785. Example: 1 gal → 3.8 L.`,

  "de-DE": `If the source content references USD prices, imperial units, or US-centric measurements,
  convert them automatically using these rules - do NOT leave US-centric figures in the output:
  * USD ($) → Euro (€). Format: "X.XXX,XX €" (€ suffix, space before). Approx rate: $1 USD ≈ 0,92 €.
  * Miles → Kilometer (km). Multiply by 1,609. Example: 60 Meilen → 97 km.
  * Inches → Zentimeter (cm). Multiply by 2,54. Example: 6 Zoll → 15,2 cm.
  * Feet → Meter (m). Multiply by 0,305. Example: 6 Fuß → 1,83 m.
  * Pounds (weight) → Kilogramm (kg). Multiply by 0,453. Example: 10 lbs → 4,5 kg.
  * Fahrenheit → Celsius. Formel: (°F − 32) × 5/9. Example: 72°F → 22°C.
  * Fluid ounces → Milliliter (ml). Multiply by 29,57. Example: 8 fl oz → 237 ml.
  * Gallons → Liter (L). Multiply by 3,785. Example: 1 Gallon → 3,8 L.`,

  "fr-FR": `If the source content references USD prices, imperial units, or US-centric measurements,
  convert them automatically using these rules - do NOT leave US-centric figures in the output:
  * USD ($) → Euro (€). Format: "X XXX,XX €" (€ suffix, non-breaking space before). Approx rate: $1 USD ≈ 0,92 €.
  * Miles → kilomètres (km). Multiply by 1,609. Example: 60 miles → 97 km.
  * Inches → centimètres (cm). Multiply by 2,54. Example: 6 pouces → 15,2 cm.
  * Feet → mètres (m). Multiply by 0,305. Example: 6 pieds → 1,83 m.
  * Pounds (weight) → kilogrammes (kg). Multiply by 0,453. Example: 10 lbs → 4,5 kg.
  * Fahrenheit → Celsius. Formule : (°F − 32) × 5/9. Example : 72°F → 22°C.
  * Fluid ounces → millilitres (ml). Multiply by 29,57. Example : 8 fl oz → 237 ml.
  * Gallons → litres (L). Multiply by 3,785. Example : 1 gallon → 3,8 L.`,

  "pt-BR": `If the source content references USD prices, imperial units, or US-centric measurements,
  convert them automatically using these rules - do NOT leave US-centric figures in the output:
  * USD ($) → Reais brasileiros (R$). Format: "R$ X.XXX,XX". Approx rate: $1 USD ≈ R$ 5,00.
    Always add parcelamento framing for any price above R$ 100: "ou Xx de R$ XX,XX sem juros".
  * Miles → quilômetros (km). Multiply by 1,609. Example: 60 milhas → 97 km.
  * Inches → centímetros (cm). Multiply by 2,54. Example: 6 polegadas → 15 cm.
  * Feet → metros (m). Multiply by 0,305. Example: 6 pés → 1,83 m.
  * Pounds (weight) → quilogramas (kg). Multiply by 0,453. Example: 10 lbs → 4,5 kg.
  * Fahrenheit → Celsius. Fórmula: (°F − 32) × 5/9. Example: 72°F → 22°C.
  * Fluid ounces → mililitros (ml). Multiply by 29,57. Example: 8 fl oz → 237 ml.
  * Gallons → litros (L). Multiply by 3,785. Example: 1 galão → 3,8 L.`,

  "en-NG": `If the source content references USD prices, imperial units, or US-centric measurements,
  convert them automatically using these rules - do NOT leave US-centric figures in the output:
  * USD ($) → Nigerian Naira (₦). Format: "₦X,XXX". Approx rate: $1 USD ≈ ₦1,500. Flag with "(aprox.)".
  * Miles → kilometres (km). Multiply by 1.609. Example: 60 miles → 97 km.
  * Inches → centimetres (cm). Multiply by 2.54. Example: 6 inches → 15 cm.
  * Feet → metres (m). Multiply by 0.305. Example: 6 ft → 1.83 m.
  * Pounds (weight) → kilograms (kg). Multiply by 0.453. Example: 10 lbs → 4.5 kg.
  * Fahrenheit → Celsius. Formula: (°F − 32) × 5/9. Example: 72°F → 22°C.
  * Fluid ounces → millilitres (ml). Multiply by 29.57. Example: 8 fl oz → 237 ml.
  * Gallons → litres (L). Multiply by 3.785. Example: 1 gal → 3.8 L.`,
};

// ── System-level cultural nuance injector ─────────────────────────────────────

/**
 * Injects a strict "Localization Directives" block into an LLM system prompt,
 * upgrading it from a generic content generator into a culturally-native writer
 * for the target market.
 *
 * Rules injected:
 *  1. Language - 100% target language, no leakage
 *  2. Native rewriting - no line-by-line translation; regional copywriting formulas
 *  3. Tone & cultural calibration - values, motivators, prohibited patterns
 *  4. Slang & idioms - mandatory native vocabulary
 *  5. SEO & search-intent alignment - hooks wired to local query patterns
 *  6. Formatting - currency, dates, numbers, punctuation, register
 *  7. Output purity - no conversational filler, no preambles, pure JSON
 *  8. Markdown preservation - structural tokens must survive inside JSON strings
 *  9. Unit & currency conversion - US-centric figures auto-converted to local equivalents
 *
 * Falls back to the unmodified basePrompt when localeProfile is null/undefined,
 * ensuring safe degradation to standard professional English.
 *
 * @param basePrompt    The original LLM system message
 * @param localeProfile A LocaleProfile from localizationProfiles.json, or null
 * @param localeCode    BCP-47 locale code (e.g. "es-MX") - used for exact table lookups
 * @returns The enriched system message
 */
/**
 * English-aware localization directives (e.g. en-NG). Unlike non-English locales,
 * there is no translation step - so we skip the "zero English words / no mixing"
 * rules and instead apply tone, culture, slang (optional), SEO, formatting and
 * currency conversion while defaulting to clear standard English.
 */
function injectEnglishLocaleDirectives(
  basePrompt: string,
  localeProfile: LocaleProfile,
  localeCode: string,
): string {
  const { language_name, regional_nuance, slang_and_idioms, seo_behavior, formatting } = localeProfile;
  const formulaGuidance = COPYWRITING_FORMULA_OVERRIDES[localeCode] ?? DEFAULT_FORMULA_GUIDANCE;
  const unitConversionRules = UNIT_CONVERSION_RULES[localeCode]
    ?? "Use the metric system and local currency throughout. Convert any US-centric figures encountered.";
  const slangDirectives = slang_and_idioms
    .map((s) => `  * "${s.term}" → ${s.meaning}. Deploy in: ${s.usage}.`)
    .join("\n");

  const block = `

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
LOCALIZATION DIRECTIVES - MANDATORY SYSTEM RULES
Target market: ${language_name} (${localeCode})
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

RULE 1 — LANGUAGE (English locale)
Write in clear, standard English appropriate to ${language_name}. Do NOT assume a single dialect or slang register - default to widely understood English and use local slang only when it fits the brand and audience. Keep this natural for both local and international readers.

COPYWRITING FORMULA FOR THIS MARKET:
${formulaGuidance}

RULE 2 — TONE & CULTURAL CALIBRATION (strictly enforce)
${regional_nuance.tone}

Embody these cultural values in every sentence:
${regional_nuance.cultural_values.map((v) => `  * ${v}`).join("\n")}

Activate these audience motivators:
${regional_nuance.motivators.map((m) => `  * ${m}`).join("\n")}

PROHIBITED patterns (will alienate this audience - treat as hard errors):
${regional_nuance.taboos.map((t) => `  ✗ ${t}`).join("\n")}

RULE 3 — SLANG & IDIOMS (optional, audience-appropriate)
Use the expressions below only where contextually appropriate - overuse or forced placement breaks trust. Never assume the whole audience shares one dialect.
${slangDirectives}

RULE 4 — SEO & SEARCH-INTENT ALIGNMENT
All hooks, opening lines, and headlines must be optimised for how ${language_name} audiences actually search.
- Primary search engine: ${seo_behavior.search_engine}
- Keyword reasoning: ${seo_behavior.keyword_style}
- Query patterns: ${seo_behavior.preferred_query_patterns.join(" | ")}
- Local market signals: ${seo_behavior.local_signals}
- Content depth target: ${seo_behavior.content_length_preference}

RULE 5 — FORMATTING (apply precisely)
- Dates: ${formatting.date_format}
- Times: ${formatting.time_format}
- Currency: ${formatting.currency}
- Number formatting: ${formatting.number_separators}
- Punctuation: ${formatting.punctuation_style}
- CTA verbs - prefer these: ${formatting.preferred_cta_verbs.join(", ")}
- Register: ${formatting.formal_register}

RULE 6 — UNIT & CURRENCY CONVERSION (automatic, no exceptions)
${unitConversionRules}
  Never leave raw USD, miles, inches, or °F in the final output.

RULE 7 — OUTPUT PURITY
Output ONLY the raw JSON object requested. No preambles, sign-offs, meta-commentary, or markdown fences.

RULE 8 — MARKDOWN STRUCTURE PRESERVATION
Preserve ## / ### / ** / lists exactly; escape newlines as \\n inside JSON string values.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
END LOCALIZATION DIRECTIVES
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`;

  return `${basePrompt}${block}`;
}

export type LocalizationMode = "marketing" | "analytical" | "creative" | "video";

export function injectCulturalNuance(
  basePrompt: string,
  localeProfile: LocaleProfile | null | undefined,
  localeCode?: string,
  mode: LocalizationMode = "marketing",
): string {
  // ── Safe fallback - English or unknown locale ────────────────────────────────
  if (!localeProfile) return basePrompt;

  // English locales (e.g. en-NG) keep tone/culture/formatting/currency rules but
  // must NOT run the "translate into X, zero English words" rules.
  if (localeCode && localeCode.toLowerCase().startsWith("en-")) {
    return injectEnglishLocaleDirectives(basePrompt, localeProfile, localeCode);
  }

  // Analytical/creative/video outputs get grounded localization guidance that
  // preserves verified facts and never forces slang or currency conversion.
  // Marketing copy keeps the full legacy directive suite below.
  if (mode !== "marketing") {
    const { language_name, regional_nuance, formatting } = localeProfile;
    const scope =
      mode === "analytical"
        ? "Every customer-facing analysis, report, strategy, persona, competitor and recommendation field."
        : mode === "creative"
          ? "Every customer-facing visible advertising caption, headline, call to action and on-image wording you author. Internal image-rendering prompts and technical setup instructions may remain English when necessary for the provider, but no English customer-facing copy may be displayed."
          : "Every customer-facing title, hook, script, approved dialogue, narration, voiceover, caption and call to action. Internal shot/technical direction may remain English when needed by the renderer, but all spoken or displayed content must use the selected language.";
    const groundedBlock = `

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
LOCALIZATION DIRECTIVES - GROUNDED ${mode.toUpperCase()} RULES
Target language: ${language_name}${localeCode ? ` (${localeCode})` : ""}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

RULE 1 — LANGUAGE (non-negotiable)
Write ${scope} entirely in ${language_name}, using natural native phrasing and the tone/register expected by that audience. Do not mix English sentences into customer-facing content.

RULE 2 — FACTUAL GROUNDING (strictly preserve)
- Keep the original meaning, verified numbers, dates, prices, currencies, units, product capabilities and source quotations intact. Do not invent or amplify claims, offers, guarantees, statistics, testimonials or awards.
- Never convert a price or factual currency amount into another currency unless an authoritative conversion is explicitly supplied in the context. Keep the source currency and amount exactly as supplied.
- Preserve exactly: business/brand names, URLs/domains, product names, personal names, customer-quoted wording, code, JSON property names, enum values, machine-readable identifiers and API parameters.
- Output language is not a market assumption: do not infer location, competitors, currency or customers from the language. Ground them only in the supplied evidence.

RULE 3 — CULTURAL CALIBRATION (natural, never forced)
${regional_nuance.tone}
Embody these cultural values where relevant:
${regional_nuance.cultural_values.map((v) => `  * ${v}`).join("\n")}
Avoid these audience taboos:
${regional_nuance.taboos.map((t) => `  ✗ ${t}`).join("\n")}
Do not force slang or idioms; use them only when natural and audience-appropriate. Never distort facts for style.

RULE 4 — FORMATTING
- Dates: ${formatting.date_format}
- Times: ${formatting.time_format}
- Number formatting: ${formatting.number_separators}
- Punctuation: ${formatting.punctuation_style}
- Preferred CTA verbs (when authoring a CTA, optional): ${formatting.preferred_cta_verbs.join(", ")}
- Currency display guidance applies only to copy you author, never to verified factual amounts: ${formatting.currency}

RULE 5 — OUTPUT PURITY
Output ONLY the requested raw JSON object or requested format. No preambles, sign-offs, meta-commentary or markdown fences. Preserve markdown headings, bold markers, lists and JSON string escaping (\\\\n) exactly. Nothing before the opening brace.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
END LOCALIZATION DIRECTIVES
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`;
    return `${basePrompt}${groundedBlock}`;
  }

  const { language_name, regional_nuance, slang_and_idioms, seo_behavior, formatting } = localeProfile;

  // Use the explicit localeCode for exact table lookups; no fragile string matching.
  const formulaGuidance = (localeCode ? COPYWRITING_FORMULA_OVERRIDES[localeCode] : null)
    ?? DEFAULT_FORMULA_GUIDANCE;

  const unitConversionRules = (localeCode ? UNIT_CONVERSION_RULES[localeCode] : null)
    ?? "Use the metric system and local currency throughout. Convert any US-centric figures encountered.";

  const slangDirectives = slang_and_idioms
    .map(s => `  * "${s.term}" → ${s.meaning}. Deploy in: ${s.usage}.`)
    .join("\n");

  const directivesBlock = `

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
LOCALIZATION DIRECTIVES - MANDATORY SYSTEM RULES
Target market: ${language_name}${localeCode ? ` (${localeCode})` : ""}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

RULE 1 — LANGUAGE (non-negotiable)
Write ALL output entirely in ${language_name}. Zero English words except internationally recognised proper nouns and brand names. A bilingual native speaker of ${language_name} must be unable to detect any machine-translated phrasing.

RULE 2 — NATIVE REWRITING (critical)
Do NOT translate English advertising frameworks, copy structures, or persuasion patterns word-for-word. REWRITE everything natively using the rhetorical style, sentence rhythm, and persuasion logic that ${language_name} audiences recognise as authentic.

COPYWRITING FORMULA FOR THIS MARKET:
${formulaGuidance}

RULE 3 — TONE & CULTURAL CALIBRATION (strictly enforce)
${regional_nuance.tone}

Embody these cultural values in every sentence:
${regional_nuance.cultural_values.map(v => `  * ${v}`).join("\n")}

Activate these audience motivators:
${regional_nuance.motivators.map(m => `  * ${m}`).join("\n")}

PROHIBITED patterns (will alienate this audience - treat as hard errors):
${regional_nuance.taboos.map(t => `  ✗ ${t}`).join("\n")}

RULE 4 — SLANG & IDIOMS (optional native vocabulary)
Naturally incorporate the expressions below only where contextually appropriate. Use judgment - do not force every term, and never sacrifice factual accuracy for slang.
${slangDirectives}

RULE 5 — SEO & SEARCH-INTENT ALIGNMENT (video scripts, ad hooks, headlines)
All hooks, opening lines, and headlines must be optimised for how ${language_name} audiences actually search - not for how English-language frameworks describe the product.

- Primary search engine: ${seo_behavior.search_engine}
- Keyword reasoning: ${seo_behavior.keyword_style}
- Align to these high-performing query patterns: ${seo_behavior.preferred_query_patterns.join(" | ")}
- Weave in these local market signals: ${seo_behavior.local_signals}

VIDEO SCRIPT RULE: The first 3 seconds of any video script must open with a hook that directly mirrors one of the search-intent patterns above. The viewer's first thought must be "this is exactly what I was looking for."

AD HOOK RULE: Headlines and opening lines must echo the phrasing patterns users type into ${seo_behavior.search_engine} - not generic English-style benefit statements rephrased in ${language_name}.

Content depth target: ${seo_behavior.content_length_preference}

RULE 6 — FORMATTING (apply precisely)
- Dates: ${formatting.date_format}
- Times: ${formatting.time_format}
- Currency: ${formatting.currency}
- Number formatting: ${formatting.number_separators}
- Punctuation: ${formatting.punctuation_style}
- CTA verbs - use ONLY these, never English equivalents: ${formatting.preferred_cta_verbs.join(", ")}
- Register: ${formatting.formal_register}

RULE 7 — OUTPUT PURITY (zero tolerance)
Your response is consumed directly by an automated pipeline. Any of the following will break the system and are strictly forbidden:
  ✗ Conversational preambles: "Here is your copy:", "Here's the translation:", "Sure, I've written:", "Of course,", "Certainly,", "As requested,"
  ✗ Sign-offs or closing remarks: "I hope this helps", "Let me know if you need changes", "Feel free to adjust"
  ✗ Meta-commentary: "Note that I used informal tone because...", "I translated this as...", "This copy follows..."
  ✗ Language-mixing: English phrases embedded inside ${language_name} copy (except proper nouns)
  ✗ Apologies or hedging: "I'm not sure if this is correct but...", "You may want to verify..."
Output ONLY the raw JSON object requested. Nothing before the opening brace. Nothing after the closing brace.

RULE 8 — MARKDOWN STRUCTURE PRESERVATION
Many output fields contain markdown formatting (##, ###, **, *, -, numbered lists). These structural tokens carry semantic meaning and must be preserved exactly:
  * ## and ### headings must remain as-is - do not convert to plain text or bold
  * **bold** markers must remain paired - never leave a dangling **
  * Bullet lists (- item) and numbered lists (1. item) must maintain their prefix characters
  * Do not add or remove blank lines inside markdown blocks - preserve the structure the schema specifies
  * JSON string escaping: use \\n for newlines inside JSON string values, never literal line breaks
  * Never wrap the JSON in markdown fences (\`\`\`json ... \`\`\`)

RULE 9 — UNIT & CURRENCY CONVERSION (automatic, no exceptions)
${unitConversionRules}
  Safety rule: use those local-format/illustrative conventions only for copy you author, never for verified factual business prices or financial claims. Keep original source currency/amount intact for factual figures; if a rate is unknown or stale, do not invent or silently perform a conversion.
  If the exact conversion rate is known, flag converted illustrative figures with "(aprox.)".

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
END LOCALIZATION DIRECTIVES
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`;

  return `${basePrompt}${directivesBlock}`;
}

// ── Legacy user-prompt renderer (kept for backwards compat) ────────────────────

/**
 * @deprecated Prefer injectCulturalNuance() injected at the system-prompt level.
 * This helper is retained so any external callers don't break during migration.
 */
export function renderLocaleBlock(locale: string | null | undefined): string {
  if (!locale) return "";
  const profile = getLocaleProfile(locale);
  return profile ? `[Locale: ${profile.language_name} - cultural directives applied at system level]` : "";
}
