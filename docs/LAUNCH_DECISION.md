# GrowthForge launch decision (authoritative, 2026-12-23, SHA `42903b5`)

Evidence is DEV-only. No live Stripe, no billable AI, no production schema or service changes.
DEV `/api/version` reports the deployed commit. Isolated suite: **708 passed / 3 skipped / 0 failed** (2026-12-23).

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


---

## Subscription billing integrity (2026-12-23, P0)

The earlier reconciliation found 3 duplicate active Sandbox subscriptions for one customer. Cancelling
those records did not remove the underlying risk, so server-authoritative subscription management now
prevents duplicates **prospectively** (`artifacts/api-server/src/lib/subscriptionManagement.ts`):

| Guarantee | Mechanism |
|---|---|
| Concurrent Checkout cannot create duplicate subscriptions | Per-account DB mutex `subscription_checkout_locks` (atomic `INSERT .. ON CONFLICT DO UPDATE .. WHERE expires_at < now() RETURNING`); losers get `409 checkout_in_progress` |
| Repeated clicks / retries cannot create a second Checkout Session | `subscription_pending_checkouts` reuses the still-valid open session (`action: "resume_checkout"`) |
| An account with a live subscription is never given a second one | `stripe.subscriptions.list(status=all)` filtered to live statuses before any Checkout; returns `already_subscribed` or a proration preview (`action: "change_plan"`) |
| Upgrades/downgrades | `POST /stripe/subscription/change` modifies the EXISTING subscription (`subscriptions.update` on the same `sub_...` id) - identity preserved |
| Proration transparency | Stripe invoice preview returned BEFORE confirmation (`create_prorations`; no immediate charge); `plans.tsx` renders a confirmation modal with credit / charge / net / projected next invoice |
| Abandoned sessions | Open Checkout sessions are expired before a new session is created |
| Delayed webhooks / retries | Entitlement + monthly allowance are reconciled immediately from the authoritative Stripe response; webhook remains idempotent (`last_stripe_event_at`) and now reads item-level `current_period_*` |
| Video packs stay independent | `/stripe/checkout/video-credits` remains `mode: "payment"` and never touches subscriptions |
| Purchased credit preserved | Plan change reconciles monthly allowance only; `purchased_video_seconds` untouched |

### Strengthened Checkout verification (`GET /stripe/checkout/subscription/verify`)
Rejects with explicit codes: missing identity metadata (400), foreign account (403), non-subscription
mode (400), missing intended plan (400), mismatched Stripe customer (409), missing subscription id
(409), price not in approved catalogue (409), price != intended tier (409). `verified` is true only when
the session is complete, the subscription is active/trialing, the account's recorded plan +
subscription id match THIS purchase, and the effective plan equals the intended tier.

### Prospectively-prevented evidence (live DEV, test-mode Stripe)
- `POST /api/stripe/checkout` {growth} as the existing Starter customer -> `200 {action: "change_plan",
  subscriptionId: "sub_1UpPgGGfF1AjsQ4B5Y2A58Hr", currentPlan: "starter", targetPlan: "growth", preview: {...}}`.
  No Checkout session, no new subscription.
- `POST /api/stripe/checkout` {starter} as the same customer -> `200 {action: "already_subscribed"}`.
- Stripe live subscription count before/after: **2** (unchanged; total all-time 5).

### Tests
`artifacts/api-server/src/__tests__/subscriptionDuplicatePrevention.test.ts` — 12 DB-backed cases:
concurrent checkout (8 parallel requests -> exactly 1 session; repeat click -> same session);
live subscription never duplicated; concurrent plan-change applies once; in-place upgrade preserves
`sub_...` id + `create_prorations` + purchased credit (120s preserved) and reconciles monthly to 750s;
video-pack independence; 7 verification rejection/acceptance cases.

## Authenticated browser acceptance (DEV, ordinary customer accounts, 2026-12-23)

| Account | Tier | Verified in the shared browser |
|---|---|---|
| charl_7890edakjh (project 122) | Starter | Dashboard badge STARTER; project 122 workspace opens all Starter tabs; Studio wallet 2m/2m + 8 blueprints; Settings "Plan & Usage: Starter"; `/plans` shows **Current plan** on Starter and offers Get-Going/Growth/Agency |
| daumanny (project 127) | Get-Going | Dashboard badge GET-GOING; Campaigns shows "Create Campaign"/"Create First Campaign" (unlocked); Social shows "Schedule for later" on a draft post; zero upgrade prompts |
| charlieokos2001 (projects 8/12/13/14) | Growth | all projects GROWTH; White-Label Reports inputs unlocked (no upgrade prompt); Reports "Generate Report"; Studio 12m30s + 50 blueprints; `/settings/branding` (My Branding) live |

- Logout (session cleared) -> `/dashboard` redirects to `/sign-in`; login again -> Growth restored; refresh persists.
- Cross-surface agreement for Growth: `/api/auth/me` growth/active, `/api/stripe/subscription` growth/active, project 13 plan growth, dashboard/settings/studio labels all Growth.
- Upgrade from Starter -> Growth shows the **proration confirmation modal** (no Stripe redirect, no success banner); cancelling leaves the account on Starter (verified: plan still `starter`).
- Fixed while verifying: `/plans` no longer shows "Start Free Trial" to paid customers, and the active tier renders a disabled "Current plan" button. `/settings/branding` (white-label UI) was missing from the DEV frontend overlay and was synced + rebuilt.
