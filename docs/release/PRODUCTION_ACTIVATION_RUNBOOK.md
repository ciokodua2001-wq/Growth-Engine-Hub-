# Production activation runbook - provider configuration, Stripe, cutover

Read-only audit performed 2026-12-24 against `/home/ubuntu/prod/app` (`growthforge-prod-api`, DB `growthforge_prod`). **No production change was made.** Apex `usegrowthforge.com` currently serves the Coming Soon static page; Caddy does not proxy the prod API yet, so production customers cannot reach the app.

## 1. Correction checklist (blocking, in order)

### 1.1 Mandatory provider configuration (same gap as DEV's P0)

Set in `/home/ubuntu/prod/app/.env` (never commit, never echo):

| Name | Value | Why |
|---|---|---|
| `WAVESPEED_API_KEY` | the WaveSpeed account key (same credential class as `WAVESPEED_AI_API_KEY`) | free-trial text generation is locked to WaveSpeed; without it trial generation fails closed |
| `WAVESPEED_COST_PER_MILLION_INPUT_TOKENS` | `0.03` | official `qwen/qwen3.7-flash` input rate (https://wavespeed.ai/llm/qwen/qwen3.7-flash) - required by the pricing guard |
| `WAVESPEED_COST_PER_MILLION_OUTPUT_TOKENS` | `0.13` | official output rate |
| `WAVESPEED_AI_API_KEY` | WaveSpeed key | video rendering (`checkMinimaxRequirements`: requires key + object-storage bucket) |
| `TURNSTILE_SECRET_KEY` | Cloudflare Turnstile secret for the **production** widget | required before `TURNSTILE_ENABLED=true` (fail-closed) |
| `TURNSTILE_HOSTNAMES` | `usegrowthforge.com,www.usegrowthforge.com` | pin the production hostnames |
| `VITE_TURNSTILE_SITE_KEY` | the production widget's site key | **build-time** - rebuild the web app after setting it |

Re-verify the model actually configured before applying rates: `WAVESPEED_TEXT_MODEL` is unset in prod, so the default `qwen/qwen3.7-flash` applies and the rates above are correct. If prod ever sets a different model, verify that model's published rates first - never invent pricing.

Leave `TURNSTILE_ENABLED` unset until the rebuilt web bundle with the production site key is live and a manual signup/login/password-reset smoke succeeds.

### 1.2 Stripe (live commerce - owner-authorised only)

| Name | Value |
|---|---|
| `STRIPE_SECRET_KEY` | **currently the literal stub `stub-no...`** - replace with the restricted live key ending `6Mp4` (or the dashboard's `sk_live_...`) |
| `STRIPE_WEBHOOK_SECRET` | signing secret of the **live** endpoint delivering `https://usegrowthforge.com/api/stripe/webhook` |
| `STRIPE_ENABLED_TIERS` | `starter,get-going,growth` (omit `agency` - server gate) |

Minimum restricted-key permissions: `checkout.sessions` r/w, `customers` r/w, `payment_intents` r, `prices` r, `products` r, `subscriptions` r/w, `billing_portal.sessions` w, `webhook_endpoints` r (optional). Not needed: Connect, issuing, payouts, file writes, Sigma.

Live webhook subscription must match the DEV event set: `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `customer.subscription.created|updated|deleted`, `customer.subscription.pending_update_applied|pending_update_expired`, `invoice.paid`, `invoice.payment_failed`, `invoice.payment_action_required`.

Lesson from DEV (do not repeat): the DEV primary `STRIPE_WEBHOOK_SECRET` was stale (the endpoint signed with the secondary), which silently made `stripe-replit-sync` skip every genuine delivery - our own handlers still ran, so the app looked healthy while the mirror tables stopped updating. After any (re)provisioning, confirm the **primary** secret is the live endpoint's secret and then deliver a genuine event.

### 1.3 Deploy the candidate (contains the readiness gate)

1. Take a logical backup of `growthforge_prod` and keep the previous build artifact + SHA.
2. Sync the release candidate (must be ≥ `0dccb6c`, includes `/api/readyz`, startup readiness logging and the customer-safe AI error policy).
3. Apply `lib/db/migrations/*.sql` and confirm success (do not accept a swallowed migration error as evidence).
4. Build API + web (`VITE_TURNSTILE_SITE_KEY` present, `PORT`, `BASE_PATH`).
5. Restart **only** `growthforge-prod-api`.
6. Gate the deployment on:
   - `curl -s localhost:4002/api/version` → candidate SHA,
   - `curl -s localhost:4002/api/healthz` → `{"status":"ok"}`,
   - `curl -s localhost:4002/api/readyz` → **`{"status":"ready"}`** with all checks `ok:true` (`token_encryption`, `text_trial_wavespeed`, `text_paid_gemini`, `text_fallback_qwen`, `video_rendering`, `turnstile`). Anything else = not ready, do not launch.
7. Confirm the journal logged `Runtime provider configuration ready` and no `INCOMPLETE` line after the final start.

### 1.4 Cutover Caddy (owner-authorised)

Comment the apex Coming Soon block (and `www` redirect), uncomment the LAUNCHED block, reload Caddy, then verify: apex `/sign-up` loads the app, `/api/healthz` and `/api/readyz` answer through the proxy, SSL valid, `www` redirects to apex.

### 1.5 Post-cutover smoke (real configuration, no stubs)

- Register a fresh trial in a private browser: Turnstile widget appears, completes, dashboard loads.
- Run Business Analysis on that trial project: completes; `trial_text_spend.spent_usd > 0`, `reserved_usd = 0`, `trial_text_operations.status = 'reconciled'`, and the spend matches the provider-billed cost within rounding.
- Verify one genuine live Stripe webhook (signed by the live endpoint) updates the mirror + user row exactly once; `pending_webhooks = 0`.
- Verify cancellation boundary: cancel → `cancelAtPeriodEnd true`, access continues to period end; withdraw → `false`.

## 2. Monitoring (after launch)

- `trial_text_spend` / `trial_text_operations`: alert if any row exceeds the `$0.14` ceiling or if a reservation stays `reserved` past its recovery window.
- `platform_credit_transactions.provider`: spend by provider (`wavespeed` vs `google-genai`).
- `campaign_reservations.status`: `reserved` vs `finalized`/`released`.
- `/api/readyz` every minute; page on non-200.
- Stripe: any event with `pending_webhooks > 0` for more than a few minutes; signature errors in the journal; paid events with no ledger row.
- Backup age (Wasabi encrypted dumps) - restore rehearsal remains a documented precondition.

## 3. Rollback

- Stop rollout. Restore the prior paired API/web artifacts by SHA (prefer full SHA rollback over cherry-picks); keep the Stripe webhook backlog intact.
- **Never** roll back Stripe records, delete ledger rows or manually replay billable provider calls. Stale `reserved` trial/campaign rows are recovered by the exactly-once reconcilers.
- A database restore requires a separately approved incident plan: pause writers, and reconcile all post-snapshot Stripe events against the ledger before resuming.
- If Turnstile locks customers out, set `TURNSTILE_ENABLED=false` and restart; existing accounts are never locked out by the flag itself.
- If a new deploy reports `readyz: not_ready`, treat it as failed: fix the env var named in the check (the response lists variable **names** only) and redeploy - do not bypass the readiness gate.
