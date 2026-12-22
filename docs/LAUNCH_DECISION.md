# GrowthForge launch decision (authoritative, 2026-12-22, SHA `888c689`)

Evidence is DEV-only. No live Stripe, no billable AI, no production schema or service changes.
DEV `/api/version` reports `888c689a8b3894a536761982976d3d00afc24bbf`. Isolated suite: **646 passed / 3 skipped / 0 failed**.
Stripe test-mode Creator Pack: checkout `cs_test_a0PMsZ0vFIlWcNhVQwJOSiWreDO0b4OCHIWJxblcbMv3XG2B4wayiQhpEs` at $45, PaymentIntent `pi_3UpJDSGfF1AjsQ4B1HzO2Ppk` **succeeded**, wallet 300s/20bp → duplicate ignored → 285s/19bp.

## Tier decisions

| Tier | Price | Engineering GO/NO-GO | Owner-controlled production activation |
|---|---|---|---|
| Trial | $0 | **GO** - quota, WaveSpeed Schnell $0.003 image path, branded PDFs | Keep trial keys/test providers; do not point trial at live billing |
| Starter | $39/mo | **GO** - access policy, wallet, Creator Pack $45 (300s/20 bp) verified in Stripe **test** mode | Swap `sk_test` → live key, live webhook, live products |
| Get-Going | $99/mo | **GO** - same billing/quota machinery as Starter | Live price IDs + webhook |
| Growth | $249/mo | **GO** - billing/quota ready; concierge customer UI still a gap | Live price IDs; concierge UI is non-blocking for paid access |
| Agency | $599/mo | **NO-GO for commercial activation** - server gate `STRIPE_ENABLED_TIERS` excludes agency until white-label settings UI acceptance | Do not enable live Agency checkout until that UI ships |

## Engineering remaining (not launch-blocking for Starter/Get-Going/Growth)

- Overlay `/api/version` historically reported `commit: unknown` because `/home/ubuntu/dev/app` is not a git checkout. Fixed by `SOURCE_COMMIT` / `.source-commit` baked into `build-info.json`.
- Isolated `billingIntegrity` fixture previously wrote the generated `stripe.products.metadata` column and deleted the product in `beforeAll`. Corrected against the real Stripe-sync schema.

## Owner-controlled production activation (do not do in this task)

1. Authorize live Stripe keys + live webhook on `growthforge-prod-api` only.
2. Confirm production DNS/SSL and Wasabi prod media credentials.
3. Explicit go-live of Agency (`STRIPE_ENABLED_TIERS` include `agency`) after white-label UI.
4. Any real-card or billable WaveSpeed/Kling generation.

## Rollback

Revert the SHA exposed by `GET /api/version`, overlay, rebuild, restart **only** the intended unit (`growthforge-dev-api` or `growthforge-prod-api`).
