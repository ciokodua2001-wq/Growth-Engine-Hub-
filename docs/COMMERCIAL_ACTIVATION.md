# GrowthForge commercial activation checklist

Authoritative as of the commit that lands this file. Evidence only - no assumed GO.

Protected owner (DEV): `owner-account [redacted]` / `FAxMVFHdJ9QFkW2MTXWezeheWoza1KiY`. Do not delete.

## GO / NO-GO

| Surface | Decision | Evidence / remaining |
|---|---|---|
| Starter Boost $19 one-time (test) | **GO** | Owner paid `cs_test_a0qPfsBmvB5okw9LsFaBOHFFsfBOHBbknwhTs6nfNxVL5npLxy9FjwbAjT`; PI `pi_3UpNqPGfF1AjsQ4B1gAISeDV` succeeded $19.00; one ledger row +120s +8 bp. Do not repeat. |
| Creator Pack $45 (test) | **NO-GO** | Needs a genuine test-mode Checkout payment. |
| Starter $39 / Get-Going $99 / Growth $249 (test) - entitlement enforcement | **GO** | Authenticated multi-tier acceptance **62/62** on `8096c99` (ordinary non-owner sessions): per-tier effective plan, advertised allowances, Studio access, white-label (Growth), project inheritance, persistence, lifecycle via signed webhooks. Completed sandbox subs mapped to accounts + duplicates reconciled (see below). Hosted owner-paid checkout NOT re-run. |
| Agency $599 | **NO-GO** | Server gate `DEFAULT_ENABLED_TIERS` excludes agency. Intentional. |
| Production live charges | **NO-GO** | Prod `STRIPE_SECRET_KEY` is a stub. Restricted key `...6Mp4` is not installed. |

## Owner-dependent (cannot be finished by engineering)

1. Pay the test-mode Checkout URLs for Creator Pack + the three subscriptions.
2. Create a Cloudflare Turnstile site (free) and set DEV env (see below). Flag stays **off** until both keys exist.
3. Authorize installing the restricted live key ending `6Mp4` into prod `.env` - not done.
4. Authorize switching apex `usegrowthforge.com` from Coming Soon to the launched Caddy block.
5. Classify any future non-test customer accounts before production cleanup (production deletion is forbidden without a separate authorization).

## Engineering (this programme)

- [x] Duplicate test webhook `we_1USRQo...` disabled; billing endpoint `we_1UpJcy...` kept.
- [x] Webhook alternate-secret fallback + negative signature tests.
- [x] Auth rate limits: 5 sign-ups / 10 sign-ins / 3 resets per IP per minute.
- [x] Turnstile middleware + widget behind `TURNSTILE_ENABLED` (default off).
- [x] `/api/version` SHA prefers live git / `SOURCE_COMMIT` over stale `.source-commit`.
- [x] DEV legal routes excluded from Caddy basic auth: `/terms` `/privacy` `/refund-policy`.
- [ ] Creator Pack + subscription hosted payments (owner).
- [ ] DEV test-account cleanup after those payments (authorized: `daumanny@`, `charlieokos2001@`, synthetics). Preserve owner.
- [ ] Email-reuse re-registration after cleanup.
- [ ] Production live key install (owner).

## Authenticated entitlement acceptance (2026-12-23, commit 8096c99, DEV)

Ordinary non-owner customer sessions (Better Auth cookie signing), DEV API `127.0.0.1:4001`. **62/62 checks PASS.**

Accounts / purchased tier:

| Account | Effective plan | Stripe subscription | Evidence |
|---|---|---|---|
| `owner-alias-C [redacted]` (project 122 owner) | starter | `sub_1UpPgGGfF1AjsQ4B5Y2A58Hr` | `/auth/me` plan=starter recordedPlan=starter status=active |
| `owner-alias-A [redacted]` | get-going | legacy (no Stripe linkage) | `/auth/me` plan=get-going |
| `owner-alias-B [redacted]` | growth | `sub_1USRSqGfF1AjsQ4BxoMTz3iF` | `/auth/me` plan=growth; white-label eligible |

Feature-by-feature (PASS):

- **Starter (project 122):** effective plan starter; listing plan starter; allowances video_blueprints 8 / long_form_content 0 / campaign_reports 1; Studio `/projects/122/videos` 200; white-label not eligible.
- **Get-Going:** effective plan get-going; allowances 20 / 30 / 2; Studio 200; white-label not eligible; new project inherits get-going.
- **Growth:** effective plan growth; allowances 50 / 75 / 5; Studio 200; white-label eligible **true**; new project inherits growth.
- **Agency commercial restriction:** `POST /stripe/checkout` with the agency price → **403** ("coming soon").
- **Persistence:** Starter entitlement stable under a brand-new session and on repeat fetch.
- **Lifecycle (signed webhooks, synthetic probe created + removed):** upgrade get-going→growth ✓; scheduled cancel keeps access until period end then `ineligible` (no allowances) ✓; past_due within 72h grace keeps plan, beyond grace → `ineligible` ✓; recovery restores growth ✓; renewal preserves purchased video credit (300s→300s) ✓.

Sandbox reconciliation (no payments repeated, no manual promotions):

- `owner-alias-C [redacted]` completed subscriptions → account `hjT4ZDC6...`; canonical Starter `sub_1UpPgGGfF1AjsQ4B5Y2A58Hr` kept. Cancelled 3 superseded duplicate active subs (`sub_1UpP2ZGfF1AjsQ4BgHg60zx2`, `sub_1UpP3HGfF1AjsQ4BHs1Pvd8G`, `sub_1UpP3vGfF1AjsQ4B63JIyGOh`).
- `owner-alias-B [redacted]` → account `pt3sZy3a...`; Growth `sub_1USRSqGfF1AjsQ4BxoMTz3iF` kept.
- Active sandbox subscriptions after reconciliation: **2** (both canonical). DB entitlement state unchanged.

## Turnstile owner setup (free)

1. Cloudflare Dashboard → Turnstile → Add site.
2. Domain: `dev.usegrowthforge.com` (later `usegrowthforge.com`).
3. Widget mode: Managed.
4. Copy site key + secret key.
5. DEV `/home/ubuntu/dev/app/.env` (never commit):

```
TURNSTILE_ENABLED=true
TURNSTILE_SECRET_KEY=
VITE_TURNSTILE_SITE_KEY=
TURNSTILE_HOSTNAMES=usegrowthforge.com,www.usegrowthforge.com,dev.usegrowthforge.com
```

Do not paste keys into chat or commit them. Leave `TURNSTILE_ENABLED` unset until you confirm you can still sign in and reset a password on DEV.

Frontend reads `VITE_TURNSTILE_SITE_KEY` at **build** time. After setting it, rebuild the SPA.
Server reads `TURNSTILE_ENABLED` + `TURNSTILE_SECRET_KEY` at process start; restart API.

Leave `TURNSTILE_ENABLED` unset until both keys are in place. Enabling the flag without a secret fails closed (503).

## Production Stripe - do not install yet

Prod today: `STRIPE_SECRET_KEY` stub; `STRIPE_WEBHOOK_SECRET` set (`whsec_1H...peIH`); DB `growthforge_prod` isolated from `growthforge_dev`.

### Env vars to set when authorized

| Name | Value |
|---|---|
| `STRIPE_SECRET_KEY` | Restricted live key `rk_live_...6Mp4` (or `sk_live_...` if that is what the dashboard key actually is) |
| `STRIPE_WEBHOOK_SECRET` | Signing secret of the **live** endpoint that POSTs `https://usegrowthforge.com/api/stripe/webhook` |
| `STRIPE_WEBHOOK_SECRET_SECONDARY` | Optional second live endpoint secret |
| `STRIPE_PUBLISHABLE_KEY` | `pk_live_...` if the client ever needs it (Checkout is hosted, so optional) |
| `STRIPE_ENABLED_TIERS` | `starter,get-going,growth` (omit agency) |

### Minimum restricted-key permissions

Must allow:

- `checkout.sessions` write + read
- `customers` write + read
- `payment_intents` read
- `prices` read
- `products` read
- `subscriptions` write + read (portal + cancel/upgrade)
- `billing_portal.sessions` write
- `webhook_endpoints` read (optional)

Must **not** need: Connect, issuing, payouts, file writes, Sigma.

### Live webhook events (match DEV billing endpoint)

- `checkout.session.completed`
- `checkout.session.async_payment_succeeded`
- `checkout.session.async_payment_failed`
- `customer.subscription.created`
- `customer.subscription.updated`
- `customer.subscription.deleted`
- `invoice.paid`
- `invoice.payment_failed`
- `invoice.payment_action_required`

### Live product mapping (create in live mode; IDs will differ from test)

Test-mode (DEV, not live):

| Plan | Product | Monthly price | Amount |
|---|---|---|---|
| Starter | `prod_VBKgi6vedtoFHz` | `price_1UAy0vGfF1AjsQ4BqYH40Int` | $39 USD |
| Get-Going | `prod_VBKgE56iwLAr6a` | `price_1UAy0wGfF1AjsQ4BLif8QG1H` | $99 USD |
| Growth | `prod_VBKg0S2DRiv3bY` | `price_1UAy0wGfF1AjsQ4BHkazSQoN` | $249 USD |
| Agency (disabled) | `prod_VBKgtqjWf33Qq6` | `price_1UAy0xGfF1AjsQ4BrMBLs44o` | $599 USD |

Each live product must have metadata `plan=starter|get-going|growth|agency`. Video packs are amount+metadata Checkout (`type=video_seconds`, `seconds=60|120|300|600|1200`), not a required catalogue product.

## Infrastructure (verified read-only)

- DEV DB: `127.0.0.1:5432/growthforge_dev`. Prod DB: `127.0.0.1:5432/growthforge_prod`. Isolated.
- DEV API :4001, prod API :4002, Caddy TLS on both hostnames (`ssl_verify_result=0`).
- Apex currently serves Coming Soon; prod API is healthy on localhost:4002 but not public.
- Encrypted Wasabi backups: last DEV `2026-12-22T03:15:01Z`, last prod `2026-12-22T04:30:01Z`.
- Trial spend defaults: target $0.09, restriction $0.11, ceiling $0.14.
- Google Calendar platform connection: `onboarding@usegrowthforge.com` / status connected. Preserve.

## Rollback

1. DEV: `git revert` + rebuild `artifacts/api-server` + `bash deploy/restart-dev.sh`.
2. DB: restore the dated `growthforge_dev-*.dump.gpg` from `s3://strapli-tech-main/_infra-backups/growthforge-dev/`.
3. Do not promote Caddy launched block or live Stripe keys as part of a DEV rollback.
