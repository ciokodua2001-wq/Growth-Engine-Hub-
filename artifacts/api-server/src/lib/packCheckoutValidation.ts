/**
 * Single authoritative validation for a one-time video-credit Checkout session.
 *
 * Used by BOTH the webhook fulfillment path and the authenticated verification
 * endpoint so the two can never drift apart. It never trusts client input:
 * every field comes from the Stripe Checkout Session and the account's stored
 * Stripe customer mapping.
 *
 * Adaptive Pricing compatibility: Stripe keeps the session's commercial
 * currency/amount in USD (`currency`, `amount_total`) and surfaces the
 * customer's local presentment separately in `presentment_details`. We validate
 * the commercial USD price only and never reject on presentment currency.
 */
import { eq } from "drizzle-orm";
import { db, usersTable } from "@workspace/db";
import { getBundleBySeconds, type CreditBundle } from "./videoConfig.js";

export type PackCheckoutShape = {
  id?: string | null;
  mode?: string | null;
  status?: string | null;
  payment_status?: string | null;
  currency?: string | null;
  amount_total?: number | null;
  customer?: string | { id?: string } | null;
  metadata?: Record<string, string> | null;
};

export type PackCheckoutReason =
  | "not_pack"
  | "missing_metadata"
  | "malformed_session"
  | "unknown_bundle"
  | "payment_not_confirmed"
  | "currency_mismatch"
  | "price_mismatch"
  | "ownership_mismatch"
  | "account_not_found";

export type PackCheckoutValidation =
  | { ok: true; userId: string; bundle: CreditBundle; amountPaidUsd: number; customerId: string }
  | { ok: false; reason: PackCheckoutReason; retryable: boolean };

export const COMMERCIAL_CURRENCY = "usd";

export async function validatePackCheckout(session: PackCheckoutShape): Promise<PackCheckoutValidation> {
  const meta = session.metadata ?? {};
  if (meta.type !== "video_seconds") return { ok: false, reason: "not_pack", retryable: false };

  const userId = typeof meta.userId === "string" ? meta.userId.trim() : "";
  // STRICT integer bundle metadata: "300abc", "300.5", "", " 300" or a
  // non-string value must never be coerced into a catalogue bundle.
  const secondsRaw = typeof meta.seconds === "string" ? meta.seconds.trim() : "";
  if (!userId || !/^[1-9][0-9]*$/.test(secondsRaw)) {
    return { ok: false, reason: "missing_metadata", retryable: false };
  }
  const seconds = Number(secondsRaw);
  if (!Number.isSafeInteger(seconds) || seconds <= 0) {
    return { ok: false, reason: "missing_metadata", retryable: false };
  }

  // Approved catalogue bundle only (never credit an arbitrary seconds value).
  const bundle = getBundleBySeconds(seconds);
  if (!bundle) return { ok: false, reason: "unknown_bundle", retryable: false };

  // Explicitly require well-formed financial fields. A missing/malformed
  // status, payment_status, currency, amount_total or mode is NOT a "pending"
  // session: it must never be acknowledged as success and must never credit.
  const mode = typeof session.mode === "string" ? session.mode : "";
  const status = typeof session.status === "string" ? session.status : "";
  const paymentStatus = typeof session.payment_status === "string" ? session.payment_status : "";
  const currency = typeof session.currency === "string" ? session.currency.trim() : "";
  const amountTotal = typeof session.amount_total === "number" ? session.amount_total : NaN;
  const malformed =
    mode === "" ||
    status === "" ||
    paymentStatus === "" ||
    currency === "" ||
    !Number.isInteger(amountTotal) ||
    amountTotal < 0;
  if (malformed) return { ok: false, reason: "malformed_session", retryable: false };

  // A pack is a one-time payment-mode Checkout only.
  if (mode !== "payment") return { ok: false, reason: "not_pack", retryable: false };

  // Explicitly confirmed completion + paid. Unpaid async-payment sessions are
  // settled later by checkout.session.async_payment_succeeded.
  if (paymentStatus !== "paid" || status !== "complete") {
    return { ok: false, reason: "payment_not_confirmed", retryable: true };
  }

  // Commercial currency + price must match the approved catalogue exactly.
  // (Presentment currency under Adaptive Pricing is intentionally ignored.)
  if (currency.toLowerCase() !== COMMERCIAL_CURRENCY) {
    return { ok: false, reason: "currency_mismatch", retryable: false };
  }
  if (amountTotal !== Math.round(bundle.priceUsd * 100)) {
    return { ok: false, reason: "price_mismatch", retryable: false };
  }

  // Authoritative customer ownership: the session's Stripe customer must be
  // the billing customer recorded on the account named in metadata.
  const customerId = typeof session.customer === "string" ? session.customer : session.customer?.id ?? null;
  if (!customerId) return { ok: false, reason: "ownership_mismatch", retryable: false };

  const [account] = await db
    .select({ id: usersTable.id, stripeCustomerId: usersTable.stripeCustomerId })
    .from(usersTable)
    .where(eq(usersTable.id, userId));
  if (!account) return { ok: false, reason: "account_not_found", retryable: false };
  if (!account.stripeCustomerId || account.stripeCustomerId !== customerId) {
    return { ok: false, reason: "ownership_mismatch", retryable: false };
  }

  return { ok: true, userId: account.id, bundle, amountPaidUsd: bundle.priceUsd, customerId };
}
