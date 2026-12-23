# Subscription lifecycle, proration and entitlement reconciliation

Status: implemented in DEV (`dev.usegrowthforge.com`), Stripe Sandbox only.
Last implementation commit: see `.source-commit` / `GET /api/version`.

## 1. Activation chain (root cause + fix)

A successful Stripe Sandbox Checkout could leave the customer on Trial. Root causes:

1. `checkout.session.completed` for **subscription** mode was ignored - the
   handler returned immediately unless `metadata.type === "video_seconds"`, so
   activation depended entirely on `customer.subscription.created`.
2. The plan was resolved from the local `stripe.products` mirror table. When the
   webhook landed before the schema sync (or the mirror was empty), `plan` was
   `null` and the account was left unchanged (no silent Starter fallback).
3. Accounts were matched only by `users.stripe_customer_id`. A missing/never
   persisted customer mapping silently stranded the customer on Trial.
4. React Query was configured with `refetchOnWindowFocus: false`, so returning
   from the Checkout tab kept a cached `project.plan === "trial"`, which is what
   made Commercial Video Studio show "Upgrade to Unlock Studio" and white-label
   settings ask for Growth.

Fixes:

- `lib/subscriptionActivation.ts`: `activateFromSubscriptionCheckout()` fetches the
  subscription from Stripe (authoritative), resolves the plan from Stripe product
  metadata, resolves the account by customer id / subscription id / `metadata.userId`
  (healing a missing customer mapping) and reconciles the account immediately.
- `webhookHandlers.ts`: subscription-mode checkout completion now activates;
  `customer.subscription.*` resolves the plan authoritatively from Stripe (mirror
  is only a fallback if the Stripe call fails).
- `GET /api/stripe/checkout/subscription/verify` reconciles on demand when Stripe
  confirms an active subscription for THAT session, so bounded client polling
  converges even with a delayed or dropped webhook. A success URL alone still
  activates nothing.
- `GET /api/stripe/subscription?reconcile=1` reconciles before answering (used by
  the pending-payment poll).
- Frontend refetches on window focus (`App.tsx`), and every surface resolves the
  plan through the owner's *effective* plan (server-side overlay).

## 2. One authoritative subscription

One recurring subscription per billing account. Upgrades/downgrades always modify
the existing subscription and item (`subscriptionService`), never creating a
second one. One-time video-credit purchases remain fully independent.

## 3. Mid-cycle upgrade policy (approved)

- `proration_behavior: "always_invoice"` - unused-time credit and the remaining
  period of the new plan are invoiced and collected immediately.
- `payment_behavior: "pending_if_incomplete"` - the change is **not** applied until
  payment succeeds. Declined / 3DS-required / abandoned payments leave the paid
  plan untouched (402 / 202 pending, no charge).
- A single server-generated `proration_date` is shared by the invoice preview and
  the final update, so the charged amount equals the previewed amount.
- `billing_cycle_anchor` is never touched: the current period end is preserved.
- Deterministic operation id (`buildAdjustmentOperationId`) is used as the Stripe
  idempotency key and as the ledger's unique key, so a retried or double-submitted
  confirmation cannot charge or entitle twice.
- Stripe is authoritative for money. GrowthForge never manufactures a charge.

## 4. Allowance reconciliation (operational entitlements)

    remainingFraction   = (periodEnd − effectiveAt) / (periodEnd − periodStart)
    additionalAllowance = (newPlan − previousPlan) × remainingFraction
    adjustedAllowance   = existingCurrentPeriodAllowance + additionalAllowance
    availableIncluded   = adjustedAllowance − consumed − outstanding reservations
    totalAvailable      = availableIncluded + purchasedBalance

- Billing periods of 28/29/30/31 days are handled from real Stripe timestamps.
- Fractions are retained across sequential upgrades (no per-upgrade rounding);
  usable capacity is floored only when compared with a consumption counter.
- `null` = explicitly unlimited.
- Category A (features: Studio, white-label, analytics, integrations) unlock in
  full immediately. Category B (storage, projects, brands, seats) switch to the
  new capacity immediately. Category C (metered consumables) are prorated.
- Purchased video seconds/blueprints are never deleted, reduced or reclassified.

## 5. Data model

Migration `lib/db/migrations/0024_subscription_adjustments.sql`:

- `subscription_adjustments` - durable ledger: account, Stripe customer /
  subscription / item, from/to plan and price, billing period, effective +
  proration timestamps, remaining fraction, previous/additional/adjusted
  allowances, consumption + purchased snapshots, invoice/payment ids, previewed
  vs charged amount, currency, logical operation id (unique), status,
  reconciliation status, failure reason.
- `subscription_period_entitlements` - effective in-period allowance override per
  account + billing period, read by every quota resolver
  (`consumeQuota`, `getQuotaRemaining`, `getQuotaUsage`, `getUserFeatureQuota`,
  campaign reservations, video wallet sync). A later plan sync or page refresh can
  no longer overwrite a prorated allowance with the full monthly limit.

## 6. Renewals, downgrades, cancellations

- Renewal (new billing period start): prior-period overrides are cleared, the full
  plan allowance is restored, consumption resets, purchased balances carry
  forward. Exactly-once via the Stripe event ordering guard + period-keyed,
  row-locked wallet reset.
- Downgrade: scheduled for the end of the current paid period via a Stripe
  subscription schedule (`proration_behavior: "none"`, no refund). Current plan and
  allowances are retained until then; `POST /api/stripe/subscription/withdraw-pending`
  withdraws a scheduled downgrade or cancellation. Nothing is ever deleted if the
  customer is over the lower plan's capacity.
- Cancellation: `cancel_at_period_end`; access retained through the paid period.
- Failed renewal: existing payment-grace policy preserved; no free replenishment.

## 7. Customer experience

Plans page shows the server-computed adjustment: due today, unused-time credit,
new plan for the remaining period, next renewal date, regular price from renewal,
and a before/after "your updated production capacity" table. Buttons are
`Confirm Upgrade - $X` / `Schedule Downgrade`. Pending payment shows
"We're confirming your subscription..." with bounded polling.

## 8. Tests

- `src/__tests__/subscriptionLifecycleProration.test.ts` (13 tests): approved
  midpoint example ($105 / 435s / 29 blueprints), consumed-usage subtraction,
  near-expiry, sequential upgrades (116.67 → 116), exhausted allowance, unlimited
  destination, 28/29/30/31-day periods, plus DB-backed reconciliation, quota
  enforcement against the adjusted limit, renewal restore, ledger idempotency and
  same-period accumulation.
- `src/__tests__/subscriptionDuplicatePrevention.test.ts` (12 tests): updated to
  the `always_invoice` + `pending_if_incomplete` policy and to the self-healing
  verifier.
- Full API suite: 70 files, 721 passed, 3 skipped.

## 9. Remaining genuine owner dependencies

- Hosted Stripe Sandbox journeys (Creator Pack purchase, multi-tier checkout) need
  a human-completed hosted Checkout page; the engineering is complete and the
  return path verifies server-side.
- Agency remains commercially disabled by configuration until separately
  authorized.
