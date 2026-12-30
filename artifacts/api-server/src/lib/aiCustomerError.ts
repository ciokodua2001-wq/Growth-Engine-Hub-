import { logger } from "./logger.js";
import type { Response } from "express";

/**
 * Customer-facing AI failure policy.
 *
 * Internal provider names, missing env vars, pricing configuration and
 * financial-guard details belong in server logs only. Customers see one
 * professional, actionable temporary-unavailability message. Deliberate
 * customer-facing budget messages (trial limit / soft threshold) keep their
 * own wording because those are product messages, not configuration details.
 */
export const AI_SERVICE_UNAVAILABLE_MESSAGE =
  "Our AI service is temporarily unavailable. Please try again in a few minutes.";

const LOCALIZED_UNAVAILABLE: Record<string, string> = {
  en: AI_SERVICE_UNAVAILABLE_MESSAGE,
  "es-MX": "Nuestro servicio de IA no está disponible temporalmente. Inténtalo de nuevo en unos minutos.",
  "de-DE": "Unser KI-Dienst ist vorübergehend nicht verfügbar. Bitte versuchen Sie es in einigen Minuten erneut.",
  "fr-FR": "Notre service d'IA est temporairement indisponible. Veuillez réessayer dans quelques minutes.",
  "pt-BR": "Nosso serviço de IA está temporariamente indisponível. Tente novamente em alguns minutos.",
};

export class AiServiceUnavailableError extends Error {
  constructor(
    public readonly internalReason: string,
    meta: Record<string, unknown> = {},
  ) {
    const lang = typeof meta.outputLanguage === "string" ? meta.outputLanguage : "en";
    super(LOCALIZED_UNAVAILABLE[lang] ?? AI_SERVICE_UNAVAILABLE_MESSAGE);
    this.name = "AiServiceUnavailableError";
    logger.error(
      { reason: internalReason, ...meta },
      "AI service unavailable (internal detail kept server-side; customer receives generic message)",
    );
  }
}

const CUSTOMER_FACING_AI_ERRORS = new Set([
  "TrialBudgetExceededError",
  "TrialSoftRestrictedError",
  "TrialDuplicateOperationError",
  "TrialConflictingOperationError",
  "UnsupportedOutputLanguageError",
  "OutputLanguageProfileMissingError",
  "OutputLanguageMismatchError",
]);

export function isCustomerFacingAiError(err: unknown): boolean {
  return err instanceof Error && CUSTOMER_FACING_AI_ERRORS.has(err.name);
}

/**
 * Convert any internal AI/provider/configuration error into the customer-safe
 * message while preserving the original reason in server logs.
 */
export function toCustomerFacingAiError(
  err: unknown,
  meta: Record<string, unknown> = {},
): Error {
  if (err instanceof AiServiceUnavailableError) return err;
  if (isCustomerFacingAiError(err)) return err as Error;
  const reason = err instanceof Error ? err.message : String(err);
  const internalName = err instanceof Error ? err.name : "UnknownError";
  return new AiServiceUnavailableError(reason, { internalName, ...meta });
}

/**
 * Send an explicit, actionable response for customer-facing AI errors
 * (language mismatch/unsupported language and trial-budget product messages).
 * Returns false for internal errors so the route keeps its generic fallback
 * and never leaks provider details.
 */
export function sendCustomerFacingAiError(res: Response, err: unknown): boolean {
  if (!isCustomerFacingAiError(err)) return false;
  const name = err instanceof Error ? err.name : "";
  const status = /OutputLanguage/.test(name) ? 422 : 409;
  res.status(status).json({
    error: err instanceof Error ? err.message : AI_SERVICE_UNAVAILABLE_MESSAGE,
  });
  return true;
}
