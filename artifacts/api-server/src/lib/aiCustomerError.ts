import { logger } from "./logger.js";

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

export class AiServiceUnavailableError extends Error {
  constructor(
    public readonly internalReason: string,
    meta: Record<string, unknown> = {},
  ) {
    super(AI_SERVICE_UNAVAILABLE_MESSAGE);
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
