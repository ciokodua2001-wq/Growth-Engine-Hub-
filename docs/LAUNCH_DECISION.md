# GrowthForge launch decision (authoritative, 2026-12-22, SHA `39946d1`)

Evidence is DEV-only. No live Stripe, no billable AI, no production schema or service changes.
DEV `/api/version` reports `39946d176b772226e1efb6b0ac3029f3334ff1bd`. Isolated suite: **660 passed / 3 skipped / 0 failed**.

## Acceptance classification (corrected - never conflate these four)

1. **Automated testing** - deterministic unit/integration suites (660 passing tests). No external provider.
2. **Simulated integration** - the Stripe Creator Pack wallet ledger + idempotency path is exercised by
   `scripts/stripeSimulatedAccountingAcceptance.ts` / `stripeSimulatedAccounting.acceptance.test.ts`, which
   construct a paid event locally, sign it, and credit the ledger **directly**. PASS on this path does **not**
   require a real hosted Checkout payment or a genuine Stripe-delivered webhook, and is therefore **not**
   genuine Checkout acceptance.
3. **Genuine external-provider acceptance** - `scripts/stripeCheckoutAcceptance.ts` requires a real Stripe
   test-mode Checkout Session that reaches `payment_status === "paid"`, a successful PaymentIntent retrieved
   server-side, and a genuine Stripe-signed `checkout.session.completed` webhook whose credit is applied by the
   server (no direct accounting call). **Owner-assisted and not yet executed** - it requires completing hosted
   Checkout with the test card and/or `stripe trigger`.
4. **Authenticated customer acceptance** - real authenticated app routes (blueprint generation + mocked render)
   consuming the purchased balance to `300s/20bp → 285s/19bp`. Part of journey #3; not yet executed.

> The prior "Stripe test-mode Creator Pack" line reported a succeeded test-mode PaymentIntent
> (`pi_3UpJDSGfF1AjsQ4B1HzO2Ppk`) and wallet `300s/20bp → 285s/19bp`. That was a **simulated accounting**
> verification (category 2): the ledger was credited directly by the script, not by a genuine Stripe webhook.
> It is preserved as simulated integration coverage, not genuine Stripe acceptance.

## Tier decisions

| Tier | Price | Engineering GO/NO-GO | Owner-controlled production activation |
|---|---|---|---|
| Trial | $0 | **GO** - quota, WaveSpeed Schnell $0.003 image path, branded PDFs | Keep trial keys/test providers; do not point trial at live billing |
| Starter | $39/mo | **GO** - access policy, wallet, Creator Pack $45 (300s/20 bp) verified via **simulated** Stripe accounting (genuine hosted Checkout journey pending) | Swap `sk_test` → live key, live webhook, live products |
| Get-Going | $99/mo | **GO** - same billing/quota machinery as Starter | Live price IDs + webhook |
| Growth | $249/mo | **GO** - billing/quota ready; concierge customer UI still a gap | Live price IDs; concierge UI is non-blocking for paid access |
| Agency | $599/mo | **NO-GO for commercial activation** - white-label settings UI has **shipped** (Account Settings → My Branding + Report Branding control + account-level branding model); pending UI acceptance before `STRIPE_ENABLED_TIERS` includes agency | Do not enable live Agency checkout until that UI acceptance completes |

## Engineering remaining (not launch-blocking for Starter/Get-Going/Growth)

- Overlay `/api/version` historically reported `commit: unknown` because `/home/ubuntu/dev/app` is not a git checkout. Fixed by `SOURCE_COMMIT` / `.source-commit` baked into `build-info.json`.
- Isolated `billingIntegrity` fixture previously wrote the generated `stripe.products.metadata` column and deleted the product in `beforeAll`. Corrected against the real Stripe-sync schema.
- Genuine hosted Stripe Checkout acceptance (journey #3) and authenticated customer acceptance (#4) remain owner-assisted.

## Owner-controlled production activation (do not do in this task)

1. Authorize live Stripe keys + live webhook on `growthforge-prod-api` only.
2. Confirm production DNS/SSL and Wasabi prod media credentials.
3. Explicit go-live of Agency (`STRIPE_ENABLED_TIERS` include `agency`) after white-label UI acceptance.
4. Any real-card or billable WaveSpeed/Kling generation.

## Rollback

Revert the SHA exposed by `GET /api/version`, overlay, rebuild, restart **only** the intended unit (`growthforge-dev-api` or `growthforge-prod-api`).
