import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Server-authoritative generation context.
 *
 * Authenticated customer requests run inside this store (see app.ts). generateJson
 * reads it so individual routes cannot forget to pass plan/userId, and so a missing
 * entitlement fails closed instead of falling through to the global provider chain.
 *
 * Internal/operator work (benchmarks, owner-authorized jobs) must pass
 * `purpose: "internal"` explicitly - it never inherits customer trial restrictions,
 * and customer calls can never opt into it by accident.
 */
export type GenerationPurpose = "customer" | "internal";

export interface GenerationContext {
  userId: string;
  plan: string | null;
  purpose: GenerationPurpose;
  projectId?: number | null;
}

const store = new AsyncLocalStorage<GenerationContext>();

export function runWithGenerationContext<T>(ctx: GenerationContext, fn: () => T): T {
  return store.run(ctx, fn);
}

export function getGenerationContext(): GenerationContext | undefined {
  return store.getStore();
}
