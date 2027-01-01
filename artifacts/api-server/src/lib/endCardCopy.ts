/**
 * End-card copy engine.
 *
 * Everything a premium commercial outro says is derived here - from the
 * business intelligence that already exists for the project. No model call is
 * made: the copy is deterministic, so a preview, a re-render and a re-applied
 * end card a week later all say exactly the same thing (and cost nothing).
 *
 * The rules are deliberately conservative. A candidate phrase has to look like
 * an advert headline (short, complete, no dangling prepositions, no numbers,
 * no parentheses) before it is allowed on screen; otherwise the engine falls
 * back to a trimmed sentence, which is dull but never wrong.
 */
import type { EndCardDerivationInput } from "./endCard.js";

export type CtaIntent =
  | "book"
  | "shop"
  | "trial"
  | "subscribe"
  | "quote"
  | "download"
  | "learn"
  | "contact"
  | "generic";

export interface HeadlineLines {
  /** Primary line (always present). */
  line1: string;
  /** Optional accent line, rendered in the style's accent treatment. */
  line2: string | null;
  source: "override" | "quote" | "clause" | "sentence";
}

// ── Language ─────────────────────────────────────────────────────────────────

export function languageBase(language: string | null | undefined): string {
  if (!language) return "en";
  const base = language.trim().toLowerCase().split(/[-_]/)[0] ?? "en";
  return /^[a-z]{2}$/.test(base) ? base : "en";
}

const RTL_LANGUAGES = new Set(["ar", "he", "fa", "ur", "ps", "yi"]);

export function isRtlLanguage(language: string | null | undefined): boolean {
  return RTL_LANGUAGES.has(languageBase(language));
}

// ── CTA localisation ─────────────────────────────────────────────────────────

const CTA_BY_LANGUAGE: Record<string, Record<CtaIntent, string>> = {
  en: {
    book: "Book now", shop: "Shop now", trial: "Start free trial", subscribe: "Subscribe today", quote: "Get a quote",
    download: "Download the app", learn: "Start learning", contact: "Contact us",
    generic: "Get started today",
  },
  es: {
    book: "Reserva ahora", shop: "Compra ahora", trial: "Empieza tu prueba gratis", subscribe: "Suscríbete hoy", quote: "Pide tu cotización",
    download: "Descarga la app", learn: "Empieza a aprender", contact: "Contáctanos",
    generic: "Empieza hoy",
  },
  fr: {
    book: "Réservez maintenant", shop: "Achetez maintenant", trial: "Essai gratuit", subscribe: "Abonnez-vous", quote: "Demandez un devis",
    download: "Téléchargez l'appli", learn: "Commencez à apprendre", contact: "Contactez-nous",
    generic: "Commencez aujourd'hui",
  },
  de: {
    book: "Jetzt buchen", shop: "Jetzt entdecken", trial: "Kostenlos testen", subscribe: "Jetzt abonnieren", quote: "Angebot anfordern",
    download: "App herunterladen", learn: "Jetzt starten", contact: "Kontakt aufnehmen",
    generic: "Heute starten",
  },
  pt: {
    book: "Reserve agora", shop: "Compre agora", trial: "Comece grátis", subscribe: "Assine hoje", quote: "Peça uma cotação",
    download: "Baixe o aplicativo", learn: "Comece a aprender", contact: "Fale conosco",
    generic: "Comece hoje",
  },
  it: {
    book: "Prenota ora", shop: "Acquista ora", trial: "Prova gratis", subscribe: "Abbonati oggi", quote: "Richiedi un preventivo",
    download: "Scarica l'app", learn: "Inizia a imparare", contact: "Contattaci",
    generic: "Inizia oggi",
  },
  nl: {
    book: "Boek nu", shop: "Shop nu", trial: "Start gratis proefperiode", subscribe: "Abonneer je vandaag", quote: "Vraag een offerte",
    download: "Download de app", learn: "Begin met leren", contact: "Neem contact op",
    generic: "Start vandaag",
  },
  tr: {
    book: "Şimdi rezervasyon yap", shop: "Şimdi alışveriş yap", trial: "Ücretsiz dene", subscribe: "Bugün abone ol", quote: "Teklif al",
    download: "Uygulamayı indir", learn: "Öğrenmeye başla", contact: "Bize ulaşın",
    generic: "Bugün başla",
  },
  ar: {
    book: "احجز الآن", shop: "تسوّق الآن", trial: "ابدأ النسخة المجانية", subscribe: "اشترك اليوم", quote: "اطلب عرض سعر",
    download: "حمّل التطبيق", learn: "ابدأ التعلّم", contact: "تواصل معنا",
    generic: "ابدأ اليوم",
  },
  hi: {
    book: "अभी बुक करें", shop: "अभी खरीदें", trial: "मुफ़्त ट्रायल शुरू करें", subscribe: "आज ही सब्सक्राइब करें", quote: "कोटेशन लें",
    download: "ऐप डाउनलोड करें", learn: "सीखना शुरू करें", contact: "संपर्क करें",
    generic: "आज ही शुरू करें",
  },
  sw: {
    book: "Weka nafasi sasa", shop: "Nunua sasa", trial: "Anza majaribio ya bure", subscribe: "Jiandikishe leo", quote: "Pata nukuu ya bei",
    download: "Pakua programu", learn: "Anza kujifunza", contact: "Wasiliana nasi",
    generic: "Anza leo",
  },
};

/** Intent keywords across the languages GrowthForge ships in. */
const INTENT_KEYWORDS: Record<CtaIntent, RegExp> = {
  book: /\b(book|booking|appointment|reservation|reserve|schedule|consultation|clinic|dental|reserv\w*|cita|reserva|termin|buchen|rendez-vous|réserver|prenota|agendar|buchung)\b/i,
  shop: /\b(shop|store|buy|order|checkout|e-?commerce|product|catalog|compra|comprar|tienda|kaufen|bestellen|shoppen|acheter|boutique|acquista|negozio|loja|comprar)\b/i,
  subscribe: /\b(subscribe|subscription|membership|plan|plans|abonn\w*|suscri\w*|suscríbete|mitgliedschaft|abonnement|abbonamento|assinar)\b/i,
  // "budget"/"pricing" used to drag every business that merely mentions money
  // into "Get a quote" - wrong for a self-serve SaaS whose real action is a
  // trial. Only explicit quote/estimate language should choose that CTA.
  quote: /\b(quote|free quote|estimate|proposal|cotizaci\w*|presupuesto|angebot|kostenvoranschlag|devis|preventivo|orçamento)\b/i,
  trial: /\b(free trial|start (?:your )?free trial|sign ?up|sign-up|saas|self-serve|free forever|start free)\b/i,
  download: /\b(download|install|app|app store|google play|descarga|herunterladen|télécharger|scarica|baixar)\b/i,
  learn: /\b(course|enrol|enroll|class|classes|learning|learn|school|tutor|exam|exams|curriculum|education|academy|students?|aprender|aprendizaje|curso|clase|escuela|examen|lernen|schule|kurs|prüfung|bildung|apprendre|école|formation|imparare|scuola|aprendizado|escola)\b/i,
  contact: /\b(contact|call us|enquir\w*|inquir\w*|speak to|contacto|contáctanos|llama|kontakt|anrufen|contacter|appeler|contatto|chiama|contato)\b/i,
  generic: /$^/,
};

export function detectCtaIntent(input: EndCardDerivationInput): CtaIntent {
  const haystack = [
    input.purchaseTriggers,
    input.businessSummary,
    input.industry,
    input.uniqueValueProposition,
    input.brandPositioning,
  ]
    .filter(Boolean)
    .join(" ");

  // Order matters: the more specific a call to action is, the earlier it wins.
  for (const intent of ["book", "shop", "trial", "subscribe", "quote", "download", "learn", "contact"] as CtaIntent[]) {
    if (INTENT_KEYWORDS[intent].test(haystack)) return intent;
  }
  return "generic";
}

export function localizedCta(intent: CtaIntent, language: string | null | undefined): string {
  const table = CTA_BY_LANGUAGE[languageBase(language)] ?? CTA_BY_LANGUAGE.en!;
  return table[intent] ?? CTA_BY_LANGUAGE.en![intent] ?? CTA_BY_LANGUAGE.en!.generic;
}

// ── Headline extraction ──────────────────────────────────────────────────────

const ARTICLES =
  /^(?:a|an|the|un|una|unos|unas|el|la|los|las|ein|eine|einen|einem|der|die|das|le|les|il|lo|gli|de|del|di|da)\s+/i;

/** Leading verbs / connectives that cannot open a headline. */
const LEADING_VERBS =
  /^(?:where|when|while|makes?|turns?|delivers?|provides?|offers?|enables?|gives?|brings?|creates?|builds?|empowers?|helps?|allows?|lets?|positions?|positions itself|ofrece|brinda|proporciona|permite|bietet|liefert|ermöglicht|schafft|macht|offre|fournit|permet|fornisce|crea|hace|convierte|verwandelt)\s+/i;

const DANGLING_TAIL =
  /(?:\s+(?:and|or|und|oder|y|o|et|ou|but|aber|pero|de|del|of|for|with|without|to|from|in|on|at|by|für|mit|von|zu|por|para|con|en|sur|avec|pour|que|which|that|who|whose|where|when|while|because|if))+\s*$/i;

const BAD_CONTENT =
  /(\d|[()\[\]{}/]|\b(?:platform|solution|provider|company|business|empresa|unternehmen|plateforme|plataforma|anbieter|hersteller|producto|service|servicio|leistungen|features?|users?|usuarios?|subjects?|alumnos|estudiantes)\b)/i;

/** Headlines that command the viewer read like campaign end frames. */
const IMPERATIVE_LEAD =
  /^(paste|get|start|discover|book|reserve|try|build|grow|launch|see|meet|unlock|transform|design|create|find|join|save|boost|automate|simplify|choose|compare|learn|explore|shop|order|download|install|register|claim|request|schedule|call|talk|apply|enrol|enroll|master|scale|win|own|run|make|turn|upgrade|supercharge|streamline|elevate|empieza|descubre|reserva|prueba|consigue|crea|diseña|comienza|starte|entdecke|buche|probiere|gestalte|beginne|commence|découvre|réserve|essaie|crée|inizia|scopri|prenota|prova|comece|descubra|experimente|crie|anza|jaribu)\b/i;

/** Phrases that are calls to action, not headlines - the card shows both. */
const CTA_LIKE =
  /^(?:start (?:your )?(?:free )?trial|start free|try (?:it )?free|sign ?up|sign-up|get started|book now|shop now|order now|subscribe|download (?:the )?app|contact us|call (?:us )?today|request a quote|get a quote)\b/i;

/** Target-audience labels that are not headlines on their own. */
const AUDIENCE_ONLY =
  /^(?:(?:small|medium|large|busy|modern|young|local|new|every|all|ambitious)\s+)?(?:teams?|business(?:es)?|founders?|owners?|companies|brands?|startups?|students?|parents?|families|professionals?|customers?|clients?|users?|companies|equipos|empresas|fundadores|clientes|estudiantes|familias|équipes?|entreprises?|fondateurs|clients|unternehmen|gründer|kunden|schüler|familias|aziende|clienti|squadre|timu|kampuni)\.?$/i;

const BENEFIT_WORDS =
  /(elektromobilität|mobilität|zukunft|freiheit|vertrauen|qualität|lösung|energie|welt|heute|jetzt|mobil|mobility|movilidad|movilidade|future|zukunft|avenir|futuro|soberan|sovereign|instant|instantly|fast|faster|quick|smart|smarter|simple|simpler|easy|easier|premium|luxury|free|more|better|best|new|live|real|every|all|world|today|now|first|trusted|proven|powerful|seconds|minutes|guarantee|welcome|comfort|comfortable|space|classroom|learning|learn|idea|ideas|energy|power|growth|scale|faster|confidence|quality|award|care|health|home|future|freedom|control|sovereign|instante|rápido|inteligente|simple|fácil|premium|gratis|mejor|nuevo|vivo|real|mundo|hoy|ahora|primero|confianza|calidad|energía|energética|soberanía|crecimiento|futuro|schnell|sofort|intelligent|einfach|besser|mehr|neu|welt|heute|jetzt|vertrauen|qualität|energie|zukunft|freiheit|komfort|sofort|rapide|simple|facile|premium|meilleur|nouveau|monde|aujourd'hui|confiance|qualité|énergie|avenir|liberté|instantaneo|semplice|migliore|nuovo|mondo|oggi|fiducia|qualità|energia|futuro)/i;

const POSSESSIVE = /^(?:your|our|my|their|its|his|her|tu|su|mi|nuestro|dein|ihr|euer|votre|notre|tono|seu|sua|your)\b/i;

const SPLIT_PATTERN =
  /\s*[;,:]\s*|\s*\u2014\s*|\s*\u2013\s*|\s+(?:and|und|oder|or|y|o|et|ou)\s+|\s+(?:that|which|who|whose|where|when|while|built|designed|tailored|made|based|specifically|including|without|covering|featuring|der|die|das|que|qui|del|de la|che|il quale)\s+/i;

const TRAILING_PREPOSITION =
  /\s+(with|mit|für|por|para|con|in|of|for|to|from|de|en|sur|avec|pour|on|at|by|zu|von|and|und|y|et)$/i;

function tidyPhrase(raw: string): string {
  let t = raw.replace(/\s+/g, " ").trim();
  // Drop parenthetical product jargon ("Total design freedom (Flex block)")
  // before scoring - an aside belongs in a feature list, not in an outro line.
  t = t.replace(/\s*\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
  t = t.replace(/^[\s"'""''*\---]+/, "").replace(/[\s"'""''*\---,.!?;:]+$/, "");
  t = t.replace(ARTICLES, "").replace(LEADING_VERBS, "").replace(ARTICLES, "");
  t = t.replace(DANGLING_TAIL, "");
  return t.trim();
}

function sentenceCase(text: string): string {
  if (!text) return text;
  return text.charAt(0).toLocaleUpperCase() + text.slice(1);
}

function wordCount(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

/** Fragments small enough to be a headline, lifted from one analysis field. */
export function extractHeadlineFragments(text: string | null | undefined): string[] {
  if (!text) return [];
  const out: string[] = [];
  const sentences = text.replace(/\s+/g, " ").split(/(?<=[.!?])\s+/);
  for (const sentence of sentences) {
    for (const piece of sentence.split(SPLIT_PATTERN)) {
      let candidate = tidyPhrase(piece);
      if (wordCount(candidate) > 6) {
        // Trim an over-long clause at its prepositions and keep whichever part
        // actually reads like a headline (the benefit is rarely the first part).
        const parts = candidate
          .split(/\s+(?:with|mit|für|por|para|con|in|of|for|to|from|de|en|sur|avec|pour|on|at|by|zu|von)\s+/i)
          .map((part) => tidyPhrase(part))
          .filter((part) => wordCount(part) >= 2 && wordCount(part) <= 6 && part.length <= 46);
        if (parts.length > 0) {
          candidate = parts.reduce((best, part) =>
            scoreHeadlineCandidate(part, 0) > scoreHeadlineCandidate(best, 0) ? part : best);
        }
      }
      if (wordCount(candidate) >= 1 && candidate.length >= 8 && candidate.length <= 46) out.push(candidate);
    }
    // Quoted taglines are usually the customer's own marketing line.
    for (const match of sentence.matchAll(/['"\u201c\u201d\u2018\u2019]([^'"\u201c\u201d\u2018\u2019]{6,42})['"\u201c\u201d\u2018\u2019]/g)) {
      const quoted = (match[1] ?? "").replace(/\s+/g, " ").trim().replace(/[.!?,;:]+$/, "");
      const quotedFixed = quoted ? quoted.charAt(0).toLocaleUpperCase() + quoted.slice(1) : quoted;
      if (wordCount(quotedFixed) >= 2 && quotedFixed.length <= 44) out.push(quotedFixed);
    }
  }
  return out;
}

export function scoreHeadlineCandidate(candidate: string, fieldWeight: number, brand?: string | null): number {
  let score = fieldWeight;
  const words = wordCount(candidate);

  if (words >= 2 && words <= 5) score += 3;
  else if (words === 1) score += 0;

  // "Paste your URL" / "Get your marketing department" is a headline; "Small
  // teams" is a target-audience label. Reward the imperative voice and enough
  // substance to actually say something, and mark audience-only fragments down.
  if (IMPERATIVE_LEAD.test(candidate)) score += 4;
  if (AUDIENCE_ONLY.test(candidate)) score -= 5;
  if (CTA_LIKE.test(candidate)) score -= 6;
  score += Math.min(3, Math.floor(candidate.length / 12));

  if (BENEFIT_WORDS.test(candidate)) score += 4;
  if (BAD_CONTENT.test(candidate)) score -= 5;
  if (TRAILING_PREPOSITION.test(candidate)) score -= 6;
  if (/^(and|or|und|y|et|o|but|aber|pero|also|auch)\b/i.test(candidate)) score -= 8;
  if (/^(it|this|that|they|we|our|its|their|the company|positioning|positions|empresa|unternehmen)\b/i.test(candidate)) score -= 7;
  if (/[,--]/.test(candidate)) score -= 4;
  if (candidate.length > 40) score -= 2;
  // A clause severed at "into" reads like a fragment, not a headline.
  if (/\b(into|in den|en el|dans le|in die)\b/i.test(candidate)) score -= 6;
  // A comparative with nothing to compare to ("más relevante") is not a headline.
  if (/\b(m[\u00e1a]s|more|mehr|plus|pi\u00f9)\s+\w+\s*$/i.test(candidate)) score -= 6;
  const brandWord = (brand ?? "").trim().toLowerCase().split(/[\s.,/]/)[0] ?? "";
  if (brandWord.length >= 4 && candidate.toLowerCase().includes(brandWord)) score -= 8;
  return score;
}

export interface HeadlineSource {
  uniqueValueProposition?: string | null;
  brandPositioning?: string | null;
  businessSummary?: string | null;
  purchaseTriggers?: string | null;
}

/**
 * Splits the winning phrase into a primary and (optionally) an accent line -
 * "Elektromobilität" / "für die breite Masse", "The world" / "your classroom".
 * This is what gives the card the two-tone typography of a real campaign end
 * frame instead of one long sentence in one weight.
 */
function splitHeadline(phrase: string): { line1: string; line2: string | null } {
  const trailing = /\s+(with|mit|für|por|para|con|in|of|for|to|from|de|en|sur|avec|pour|on|at|by|zu|von)\s+(.+)$/i.exec(phrase);
  if (trailing && trailing.index >= 6) {
    const head = phrase.slice(0, trailing.index).trim();
    const tail = `${trailing[1]} ${trailing[2]}`.trim();
    // A one-word head ("Adapts" / "to every learner") reads like a fragment, so
    // the first line must carry at least two words.
    if (wordCount(head) >= 2 && wordCount(tail) >= 1 && tail.length <= 34) {
      return { line1: sentenceCase(head), line2: tail };
    }
  }
  const possessive = /^(.*\S)\s+((?:your|our|my|their|tu|su|mi|dein|ihr|votre|notre|seu|sua)\s+.+)$/i.exec(phrase);
  if (possessive && wordCount(possessive[1] ?? "") >= 2 && wordCount(possessive[2] ?? "") <= 4) {
    return { line1: sentenceCase(possessive[1] ?? ""), line2: possessive[2] ?? null };
  }
  return { line1: sentenceCase(phrase), line2: null };
}

function trimToWidth(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const cut = text.slice(0, maxChars);
  const lastSpace = cut.lastIndexOf(" ");
  let out = lastSpace > maxChars * 0.5 ? cut.slice(0, lastSpace) : cut;
  out = out.replace(/[,;:.!?\-\u2013\u2014\s]+$/, "");
  return `${out.replace(/[.!?]+$/, "")}`;
}

/**
 * Headline for the end card: the customer's override, else the strongest short
 * phrase in the business analysis, else a trimmed first sentence. Always one
 * to two lines, always complete, never truncated mid-word.
 */
export function deriveHeadlineLines(
  input: HeadlineSource & EndCardDerivationInput,
  override?: string | null,
): HeadlineLines {
  if (override && override.trim()) {
    const clean = override.replace(/\s+/g, " ").trim().replace(/[.!?]+$/, "");
    const parts = clean.split(/(?<=[.!?])\s+/).filter(Boolean);
    if (parts.length >= 2) {
      const [first, ...rest] = parts;
      return {
        line1: sentenceCase(trimToWidth(first!.replace(/[.!?]+$/, ""), 44)),
        line2: rest.join(" ").replace(/[.!?]+$/, "") || null,
        source: "override",
      };
    }
    const split = splitHeadline(clean);
    return { ...split, source: "override" };
  }

  const brandHint = (input.brandingCompanyName || input.projectName || "")
    .replace(/^https?:\/\//i, "")
    .replace(/^www\./i, "")
    .split(".")[0] ?? "";
  const pool: Array<{ text: string; score: number }> = [];
  const fields: Array<[string | null | undefined, number]> = [
    [input.brandPositioning, 3],
    [input.uniqueValueProposition, 3],
    [input.businessSummary, 1],
    [input.purchaseTriggers, -1],
  ];
  for (const [text, weight] of fields) {
    for (const fragment of extractHeadlineFragments(text)) {
      const isQuote = /['"\u201c\u201d\u2018\u2019]/.test(text ?? "") && (text ?? "").toLowerCase().includes(fragment.toLowerCase());
      pool.push({ text: fragment, score: scoreHeadlineCandidate(fragment, weight, brandHint) + (isQuote ? 3 : 0) });
    }
  }

  pool.sort((a, b) => b.score - a.score);
  const best = pool[0];
  if (best && best.score >= 4) {
    const split = splitHeadline(best.text);
    return { ...split, source: "clause" };
  }

  // Fallback: the first sentence of the UVP, trimmed.
  const fallback = (input.uniqueValueProposition ?? input.brandPositioning ?? input.businessSummary ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (fallback) {
    const firstSentence = fallback.split(/(?<=[.!?])\s+/)[0] ?? fallback;
    const trimmed = trimToWidth(firstSentence.replace(/[.!?]+$/, ""), 46);
    const split = splitHeadline(trimmed);
    return { ...split, line1: sentenceCase(split.line1), source: "sentence" };
  }

  const brand = (input.brandingCompanyName || input.projectName || "").trim();
  return {
    line1: brand || "Thank you for watching",
    line2: input.industry ? trimToWidth(input.industry, 34) : null,
    source: "sentence",
  };
}

// ── Sector detection (drives the visual direction) ───────────────────────────

export type Sector =
  | "education"
  | "technology"
  | "automotive"
  | "energy"
  | "property"
  | "health"
  | "food"
  | "retail"
  | "finance"
  | "industrial"
  | "creative"
  | "generic";

const SECTOR_PATTERNS: Array<[Sector, RegExp]> = [
  // Order matters: specific verticals first, technology (a very broad signal) last.
  ["education", /\b(educat\w*|edtech|learning|schools?|curriculum|courses?|students?|universit\w*|academy|tutor\w*|exams?|bildung|lernen|schule|studium|aprendizaje|educaci\w*|escuela|curso|alumnos?|formation|école|apprendimento|scuola|k-12|k12)\b/i],
  ["automotive", /\b(automotive|automobil\w*|cars?|vehicles?|electric vehicle|ev|motor\w*|mobility|fahrzeug\w*|pkw|elektroauto\w*|voitures?|automobile|vehículos?|automação)\b/i],
  ["energy", /\b(oil|gas|energy|energía|energie|petrol\w*|petróleo|refin\w*|power plant|utilit\w*|electricity|solar|renewables?|strom|énergie|energia|soberanía energética)\b/i],
  ["property", /\b(real estate|property|properties|interior\w*|architect\w*|housing|furniture|mattress\w*|beds?|sleep|inmobiliaria|muebles?|colch\w*|immobil\w*|möbel|matratze|immobilier|meuble|arredo|imobiliária)\b/i],
  ["health", /\b(health\w*|clinic\w*|dental|medical|wellness|therapy|fitness|gym|spa|pharma\w*|salud|clínica|dentista|bienestar|gesundheit|klinik|santé|clinique|saúde)\b/i],
  ["food", /\b(restaurants?|food|cafés?|cafes?|coffee|bakery|kitchen|chef|catering|menus?|comida|restaurante|cocina|essen|lebensmittel|nourriture|cuisine|cibo)\b/i],
  ["retail", /\b(shops?|store|stores|retail|ecommerce|e-commerce|boutique|marketplace|fashion|clothing|apparel|tienda|comercio|einzelhandel|magasin|negozio|loja|varejo)\b/i],
  ["finance", /\b(finance|bank\w*|insurance|invest\w*|accounting|loans?|credit|fintech|tax|wealth|finanz\w*|versicherung|banco|seguros?|inversión|banque|assurance|finanza)\b/i],
  ["industrial", /\b(manufactur\w*|industrial|construction|logistics|supply chain|factory|machinery|engineering|steel|mining|industria|construcción|logística|fabrik|bau|herstellung|industrie|fabrication|manifattura|refinery|refinería)\b/i],
  ["creative", /\b(studio|studios|design|agency|creative|branding|photograph\w*|video|film|music|art\b|media|marketing|advertis\w*|diseño|estudio|kreativ\w*|créatif|designer)\b/i],
  ["technology", /\b(software|saas|ai\b|artificial intelligence|platform|apps?|developer|cloud|data|analytics|automation|prototypes?|low-code|tech|digital|cyber|robotics?|inteligencia artificial|logiciel|programmierung|tecnolog\w*)\b/i],
];

export function detectSector(input: {
  industry?: string | null;
  businessSummary?: string | null;
  uniqueValueProposition?: string | null;
  brandPositioning?: string | null;
}): Sector {
  const haystack = [
    input.industry,
    input.uniqueValueProposition,
    input.brandPositioning,
    input.businessSummary,
  ]
    .filter(Boolean)
    .join(" ");
  for (const [sector, pattern] of SECTOR_PATTERNS) {
    if (pattern.test(haystack)) return sector;
  }
  return "generic";
}
