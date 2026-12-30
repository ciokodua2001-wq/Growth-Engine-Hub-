import { deductPlatformCredits } from "./platformCredits.js";
import {
  appendOutputLanguage,
  resolveEffectiveOutputLanguage,
  languageInfo,
  OutputLanguageProfileMissingError,
  OutputLanguageMismatchError,
} from "./outputLanguage.js";
import { reserveTrialTextSpend, reconcileTrialTextSpend, releaseTrialTextSpend, getTrialTextSpend, sizeTrialMaxTokens } from "./trialBudget.js";
import { buildTrialOperationKey, contentHashOf, conservativeInputTokenBound } from "./operationKey.js";
import { getGenerationContext } from "./generationContext.js";
import { getLocaleProfile, injectCulturalNuance, type LocalizationMode } from "./localization.js";
import { validateJsonLanguage } from "./languageValidation.js";
import { callGeminiRaw, callQwenRaw, callWavespeedRaw, isProviderOutageError, type RawTextCall } from "./textProviders.js";
import { AiServiceUnavailableError, toCustomerFacingAiError } from "./aiCustomerError.js";
import {
  checkTextProviderReadiness,
  describeTextProviderChain,
  getActiveTextProvider,
  getQwenCostRates,
  getWavespeedCostRates,
  getTextProviderChain,
  getTrialTextProvider,
  getTrialExpenditureTargetUsd,
  resolveTextProviderChainForPlan,
  type QwenTextTier,
  type TextProvider,
} from "./textProviderConfig.js";

// Provider note: these two tiers are how ALL LLM text leaves GrowthForge (32
// call sites across routes/libraries). ACTIVE_TEXT_PROVIDER decides which
// transport answers - "gemini" (default, the models named below) or "qwen"
// (Qwen-Flash, for the Gemini-vs-Qwen benchmark). The model constants below
// describe the Gemini side only; see textProviderConfig.ts + textProviders.ts.
// Note `thinkingLevel` is a Gemini-only knob - Qwen runs instant mode unless
// QWEN_ALLOW_THINKING=true (see qwenThinkingEnabled()).

// Full-quality tier - campaign generation, ad copy, video scripts, automated
// workflows: everything that needs real reasoning quality.
// NOTE: gemini-2.5-flash/-lite return 404 "no longer available to new users"
// on freshly-created API keys (Google gates older model generations behind a
// grandfathering rule) - see .agents/memory/google-ai-stack-migration.md.
// Pricing: $1.50/M input tokens, $7.50/M output tokens
const MODEL = "gemini-3.6-flash";
const COST_PER_INPUT_TOKEN  = 1.50 / 1_000_000;
const COST_PER_OUTPUT_TOKEN = 7.50 / 1_000_000;


// Fast/cheap tier - used for Forge AI agent chat (intent classification +
// conversational replies), where latency and cost matter more than depth.
// ~5x cheaper than gemini-3.6-flash; imperceptible quality difference for
// chat/routing tasks. Pricing: $0.25/M input tokens, $1.50/M output tokens
const FAST_MODEL = "gemini-3.1-flash-lite";
const FAST_COST_PER_INPUT_TOKEN  = 0.25 / 1_000_000;
const FAST_COST_PER_OUTPUT_TOKEN = 1.50 / 1_000_000;

/**
 * The exact per-tier Gemini config production uses, exported so the
 * provider-vs-provider benchmark measures the real path instead of a copy of
 * these constants that could drift away from it.
 */
export const TEXT_TIERS = {
  quality: {
    geminiModel: MODEL,
    geminiCostPerInputToken: COST_PER_INPUT_TOKEN,
    geminiCostPerOutputToken: COST_PER_OUTPUT_TOKEN,
    thinkingLevel: "low" as const,
  },
  fast: {
    geminiModel: FAST_MODEL,
    geminiCostPerInputToken: FAST_COST_PER_INPUT_TOKEN,
    geminiCostPerOutputToken: FAST_COST_PER_OUTPUT_TOKEN,
    thinkingLevel: "minimal" as const,
  },
};

function extractJsonBlock(text: string): string {
  // Prefer the entire JSON document. Markdown fences can legally occur inside
  // a JSON string (e.g. report body), so never extract those as wrappers.
  const trimmed = text.trim();
  try {
    JSON.parse(trimmed);
    return trimmed;
  } catch {
    // Only a fence at the beginning of the response can wrap the payload.
  }
  const candidate = trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  try {
    JSON.parse(candidate);
    return candidate;
  } catch {
    // Fall back to recovery for prose around a JSON object.
  }

  // Case 3: locate the outermost { ... } in whatever we have.
  const firstBrace = candidate.indexOf("{");
  const lastBrace  = candidate.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
    return candidate.slice(firstBrace, lastBrace + 1);
  }
  return candidate.trim();
}

/**
 * Shared text-model call: locale enrichment -> provider transport -> JSON
 * recovery -> platform-credit accounting.
 *
 * Both providers land here, so switching ACTIVE_TEXT_PROVIDER does not change
 * what routes see: same `AI response was not valid JSON` / `AI response was
 * truncated` errors, same credit rows, same optional locale injection.
 */
async function callTextModel<T>(params: {
  tier: QwenTextTier;
  provider?: TextProvider;
  plan?: string | null;
  userId?: string | null;
  operationKey?: string;
  essential?: boolean;
  purpose?: "customer" | "internal";
  geminiModel: string;
  geminiCostPerInputToken: number;
  geminiCostPerOutputToken: number;
  system: string;
  prompt: string;
  maxTokens?: number;
  thinkingLevel: "minimal" | "low" | "medium" | "high";
  label?: string;
  locale?: string;
  projectId?: number | null;
}): Promise<T> {
  const outcome = await runTextModel<T>(params);
  return outcome.data;
}

export interface TextModelOutcome<T> {
  data: T;
  provider: TextProvider;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  latencyMs: number;
}

/**
 * Same as callTextModel but hands back the transport metadata (which provider
 * answered, tokens, wall-clock latency). The benchmark harness needs exactly
 * this, and production routes ignore it - keeping the two paths on one code
 * path rather than a parallel "benchmark-only" implementation that could drift.
 */
export async function runTextModel<T>(params: {
  tier: QwenTextTier;
  provider?: TextProvider;
  plan?: string | null;
  userId?: string | null;
  operationKey?: string;
  essential?: boolean;
  purpose?: "customer" | "internal";
  geminiModel: string;
  geminiCostPerInputToken: number;
  geminiCostPerOutputToken: number;
  system: string;
  prompt: string;
  maxTokens?: number;
  thinkingLevel: "minimal" | "low" | "medium" | "high";
  label?: string;
  locale?: string;
  projectId?: number | null;
}): Promise<TextModelOutcome<T>> {
  const localizationMode: LocalizationMode = (() => {
    const label = (params.label ?? "").toLowerCase();
    if (/image|studio|thumbnail|visual/.test(label)) return "creative";
    if (/video|scene|blueprint|script|dialogue|narration|voiceover|caption|storyboard/.test(label)) return "video";
    if (/analy|persona|strategy|competitor|seo|report|insight|watchdog|research|geo/.test(label)) return "analytical";
    return "marketing";
  })();

  // ── Cultural nuance injection ─────────────────────────────────────────────
  // Fetch the locale profile (null = English fallback) and upgrade the system
  // prompt with native copywriting directives before the request is sent.
  // injectCulturalNuance() is a no-op when profile is null, so English calls
  // are completely unaffected in both behaviour and token cost.
  const als = getGenerationContext();
  // Project-wide output language: explicit per-request locale wins, otherwise
  // the persistent project preference (see routes/projects PATCH output-language).
  const effectiveOutputLanguage = await resolveEffectiveOutputLanguage(
    params.locale,
    params.projectId ?? als?.projectId ?? null,
  );
  let localeProfile: ReturnType<typeof getLocaleProfile> = null;
  if (effectiveOutputLanguage !== "en") {
    localeProfile = getLocaleProfile(effectiveOutputLanguage);
    if (!localeProfile) {
      throw new OutputLanguageProfileMissingError(effectiveOutputLanguage);
    }
  }
  const enrichedSystem = appendOutputLanguage(
    injectCulturalNuance(params.system, localeProfile, effectiveOutputLanguage, localizationMode),
    effectiveOutputLanguage,
  );
  const transportParams = {
    system: enrichedSystem,
    prompt: params.prompt,
    maxTokens: params.maxTokens,
    thinkingLevel: params.thinkingLevel,
  };

  const purpose = params.purpose ?? als?.purpose ?? "customer";
  const userId = params.userId ?? als?.userId ?? null;
  const plan = params.plan ?? als?.plan ?? null;
  const KNOWN_PAID_PLANS = new Set(["starter", "get-going", "growth", "agency"]);

  let chain: TextProvider[];
  if (purpose === "internal") {
    chain = params.provider ? [params.provider] : getTextProviderChain();
  } else if (!userId || plan == null || plan === "") {
    throw new AiServiceUnavailableError("Account entitlement could not be resolved for text generation.", {
      label: params.label,
      plan,
      userId,
    });
  } else if (plan === "trial") {
    // Explicit provider overrides cannot circumvent trial restrictions.
    chain = [getTrialTextProvider()];
  } else if (!KNOWN_PAID_PLANS.has(plan)) {
    throw new Error("Account entitlement could not be resolved for text generation.");
  } else {
    chain = resolveTextProviderChainForPlan(plan);
  }

  const isTrial = purpose === "customer" && plan === "trial";
  let trialReservedUsd = 0;
  let trialOperationKey = params.operationKey ?? "";
  if (isTrial) {
    if (!userId) {
      throw new AiServiceUnavailableError("Trial text generation requires an authenticated account.", {
        label: params.label,
      });
    }
    const wsRates = getWavespeedCostRates();
    if (wsRates.costPerInputToken <= 0 || wsRates.costPerOutputToken <= 0) {
      throw new AiServiceUnavailableError(
        "WaveSpeed pricing is not configured - billable trial execution is blocked.",
        { label: params.label, userId, provider: "wavespeed" },
      );
    }
    // $0.09 target is operational (size unspecified maxTokens toward remaining
    // budget) - never shrink below the structured-JSON floor, never shrink an
    // explicit maxTokens. $0.11 restriction and $0.14 ceiling still apply.
    const inputTokensBound = conservativeInputTokenBound(transportParams.system + transportParams.prompt);
    const spend = await getTrialTextSpend(userId);
    const sized = sizeTrialMaxTokens({
      requestedMaxTokens: params.maxTokens,
      inputTokensBound,
      costPerInputToken: wsRates.costPerInputToken,
      costPerOutputToken: wsRates.costPerOutputToken,
      committedUsd: spend.spentUsd + spend.reservedUsd,
      targetUsd: getTrialExpenditureTargetUsd(),
    });
    transportParams.maxTokens = sized.maxTokens;
    trialReservedUsd = sized.estimatedUsd;
    const hash = contentHashOf(transportParams.system, transportParams.prompt, params.label);
    trialOperationKey = params.operationKey || buildTrialOperationKey({
      userId,
      kind: params.label ?? params.tier ?? "generate",
      system: transportParams.system,
      prompt: transportParams.prompt,
      label: params.label,
      projectId: als?.projectId ?? null,
    });
    const reservation = await reserveTrialTextSpend(userId, trialReservedUsd, trialOperationKey, {
      essential: params.essential === true,
      contentHash: hash,
      projectId: als?.projectId ?? null,
    });
    if (reservation.duplicate && reservation.status === "reconciled" && reservation.resultJson !== undefined) {
      return {
        data: reservation.resultJson as T,
        provider: "wavespeed",
        model: "replay",
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        latencyMs: 0,
      };
    }
  }

  try {
    let outcome = await runTextModelInner<T>(params, chain, transportParams);
    // Validate meaningful human-readable output for every supported language
    // before it is accepted as successful - including English, because a project
    // grounded in another language can otherwise keep returning that language
    // after the customer switches back to English. One bounded corrective
    // regeneration is allowed; customer quota is consumed once by the route,
    // never per internal correction attempt.
    const firstVerdict = validateJsonLanguage(outcome.data, effectiveOutputLanguage);
    if (!firstVerdict.ok) {
      console.warn(
        `[output-language] ${params.label ?? "AI call"} returned ${firstVerdict.detected ?? "wrong language"} ` +
          `instead of ${effectiveOutputLanguage}; issuing one corrective regeneration.`,
      );
      const correctiveSystem =
        `${enrichedSystem}\n\n` +
        `CRITICAL LANGUAGE CORRECTION: The previous response was written in ` +
        `${firstVerdict.detected ?? "a different language"} instead of ${effectiveOutputLanguage}. ` +
        `Regenerate the ENTIRE response in ${languageInfo(effectiveOutputLanguage).name} (${effectiveOutputLanguage}); ` +
        `every customer-facing human-readable string must be written in ${languageInfo(effectiveOutputLanguage).name}. ` +
        `Keep JSON keys, enum values, identifiers, URLs, brand names and verified source facts unchanged, but ` +
        `localize every customer-facing human-readable string. Do not explain this correction.`;
      const retried = await runTextModelInner<T>(params, chain, { ...transportParams, system: correctiveSystem });
      const secondVerdict = validateJsonLanguage(retried.data, effectiveOutputLanguage);
      if (!secondVerdict.ok) {
        throw new OutputLanguageMismatchError(effectiveOutputLanguage, secondVerdict.detected);
      }
      outcome = retried;
    }
    if (isTrial && userId) {
      try {
        await reconcileTrialTextSpend(userId, trialOperationKey, trialReservedUsd, outcome.costUsd, outcome.data);
      } catch (err) {
        console.error("[trial-budget] reconcile failed", err);
        throw err;
      }
    }
    return outcome;
  } catch (err) {
    if (isTrial && userId && trialReservedUsd > 0) {
      const actual = typeof (err as { costUsd?: number }).costUsd === "number"
        ? (err as { costUsd: number }).costUsd
        : trialReservedUsd; // uncertain / parse-after-charge: preserve the reserved amount
      const isPreExecution = err instanceof Error && /not configured|entitlement|authenticated account/i.test(err.message);
      try {
        if (isPreExecution && !(typeof (err as { costUsd?: number }).costUsd === "number")) {
          await releaseTrialTextSpend(userId, trialOperationKey, trialReservedUsd, 0);
        } else {
          await reconcileTrialTextSpend(userId, trialOperationKey, trialReservedUsd, actual);
        }
      } catch (finErr) {
        console.error("[trial-budget] post-failure accounting failed", finErr);
      }
    }
    // Internal provider names / pricing / guard details stay in the logs
    // (AiServiceUnavailableError logs them); customers get the generic message.
    throw toCustomerFacingAiError(err, { label: params.label, plan, userId, outputLanguage: effectiveOutputLanguage });
  }
}

async function runTextModelInner<T>(
  params: {
    tier: QwenTextTier;
    geminiModel: string;
    geminiCostPerInputToken: number;
    geminiCostPerOutputToken: number;
    maxTokens?: number;
    label?: string;
  },
  chain: TextProvider[],
  transportParams: { system: string; prompt: string; maxTokens?: number; thinkingLevel: "minimal" | "low" | "medium" | "high" },
): Promise<TextModelOutcome<T>> {
  const attempt = async (provider: TextProvider): Promise<RawTextCall> => {
    if (provider === "wavespeed") {
      const readiness = checkTextProviderReadiness("wavespeed");
      if (!readiness.ok) throw new Error(readiness.reason ?? "Trial text provider is not configured");
      return callWavespeedRaw(transportParams);
    }
    if (provider !== "qwen") return callGeminiRaw(params.geminiModel, transportParams);
    const readiness = checkTextProviderReadiness("qwen");
    if (!readiness.ok) throw new Error(readiness.reason ?? "Qwen text provider is not configured");
    return callQwenRaw(params.tier, transportParams);
  };

  const failures: string[] = [];
  let raw: RawTextCall | null = null;
  let servedBy: TextProvider = chain[0]!;

  for (const [index, provider] of chain.entries()) {
    try {
      raw = await attempt(provider);
      servedBy = provider;
      break;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      failures.push(`${provider}: ${message}`);
      // Only a transport/account outage moves to the next provider; anything
      // else surfaces to the caller completely unchanged.
      if (!isProviderOutageError(err)) throw err;

      const next = chain[index + 1];
      if (!next) {
        // Chain exhausted. Report EVERY reason, oldest first, so the operator
        // still sees the original outage (e.g. "prepayment credits are
        // depleted") instead of only the fallback's failure.
        console.warn(
          `[text-provider] no text provider available for ${params.label ?? "AI call"} (${describeTextProviderChain(chain)}): ${failures.join(" | ")}`,
        );
        throw new Error(
          `All text providers failed (${describeTextProviderChain(chain)}) - ${failures.join(" | ")}`,
        );
      }
      console.warn(
        `[text-provider] ${provider} unavailable for ${params.label ?? "AI call"} - failing over to ${next}. Reason: ${message}`,
      );
    }
  }

  if (!raw) {
    // Every provider in the chain was unreachable: report all reasons so the
    // operator can see the original outage, not just the last error.
    throw new Error(`All text providers failed (${describeTextProviderChain(chain)}) - ${failures.join(" | ")}`);
  }

  const rates = servedBy === "qwen" ? getQwenCostRates() : servedBy === "wavespeed" ? getWavespeedCostRates() : null;
  const costPerInputToken = rates ? rates.costPerInputToken : params.geminiCostPerInputToken;
  const costPerOutputToken = rates ? rates.costPerOutputToken : params.geminiCostPerOutputToken;
  return finishCall<T>(
    raw,
    costPerInputToken,
    costPerOutputToken,
    params.label,
    params.maxTokens,
  );
}

function finishCall<T>(
  raw: RawTextCall,
  costPerInputToken: number,
  costPerOutputToken: number,
  label: string | undefined,
  maxTokens: number | undefined,
): TextModelOutcome<T> {
  const cost = raw.inputTokens * costPerInputToken + raw.outputTokens * costPerOutputToken;
  const creditProvider =
    raw.provider === "qwen" ? "qwen" :
    raw.provider === "wavespeed" ? "wavespeed" :
    "google-genai";
  const ctxUser = getGenerationContext()?.userId;
  deductPlatformCredits(
    creditProvider,
    cost,
    `${label ?? "AI call"} (${raw.provider}/${raw.inputTokens} in / ${raw.outputTokens} out tokens)`,
    ctxUser ? { userId: ctxUser } : undefined,
  ).catch(() => {});

  const jsonText = extractJsonBlock(raw.text);
  const maxOutputTokens = maxTokens ?? 8192;

  let data: T;
  try {
    data = JSON.parse(jsonText) as T;
  } catch {
    const parseErr = new Error(
      raw.truncatedAtTokenLimit
        ? `AI response was truncated (hit the ${maxOutputTokens}-token output limit) before it finished ` +
          `- increase maxTokens for this call. Partial output: ${raw.text.slice(0, 300)}`
        : `AI response was not valid JSON: ${raw.text.slice(0, 500)}`,
    ) as Error & { costUsd: number };
    parseErr.costUsd = cost;
    throw parseErr;
  }

  return {
    data,
    provider: raw.provider,
    model: raw.model,
    inputTokens: raw.inputTokens,
    outputTokens: raw.outputTokens,
    costUsd: cost,
    latencyMs: raw.latencyMs,
  };
}

/**
 * Full-quality generation (Gemini 3.6 Flash, or Qwen-Flash when
 * ACTIVE_TEXT_PROVIDER=qwen) - used for all content and analysis
 * (campaign generation, ad copy, landing page code, video scripts, tutoring text).
 * Pass `locale` (BCP-47 code, e.g. "es-MX") to upgrade the system prompt with
 * native copywriting directives via injectCulturalNuance(). Omit for English.
 * `thinkingLevel` defaults to "low" - these are template-filling/structured-JSON
 * tasks, not open-ended reasoning, so a large thinking budget only risks eating
 * into maxTokens and truncating the response. Override upward only for prompts
 * that genuinely need multi-step reasoning.
 */
export async function generateJson<T>(params: {
  system: string;
  prompt: string;
  maxTokens?: number;
  thinkingLevel?: "minimal" | "low" | "medium" | "high";
  label?: string;
  locale?: string;
  projectId?: number | null;
  plan?: string | null;
  provider?: TextProvider;
  userId?: string | null;
  operationKey?: string;
  essential?: boolean;
  purpose?: "customer" | "internal";
}): Promise<T> {
  return callTextModel<T>({
    tier: "quality",
    ...TEXT_TIERS.quality,
    ...params,
  });
}

/**
 * Fast, low-cost generation (Gemini 3.1 Flash-Lite, or the QWEN_FAST_TEXT_MODEL
 * when ACTIVE_TEXT_PROVIDER=qwen) - used exclusively for Forge AI
 * agent chat (intent classification + conversational replies). ~5x cheaper than the
 * full tier with no perceptible quality difference for chat and routing tasks.
 * Locale injection is intentionally omitted here - chat responses are always in English.
 */
export async function generateJsonFast<T>(params: {
  system: string;
  prompt: string;
  maxTokens?: number;
  thinkingLevel?: "minimal" | "low" | "medium" | "high";
  label?: string;
  locale?: string;
  projectId?: number | null;
  plan?: string | null;
  provider?: TextProvider;
  userId?: string | null;
  operationKey?: string;
  essential?: boolean;
  purpose?: "customer" | "internal";
}): Promise<T> {
  return callTextModel<T>({
    tier: "fast",
    ...TEXT_TIERS.fast,
    ...params,
    essential: params.essential ?? true,
  });
}
