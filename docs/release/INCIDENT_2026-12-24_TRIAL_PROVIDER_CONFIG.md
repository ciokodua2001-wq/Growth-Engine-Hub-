# Incident 2026-12-24 - free-trial generation blocked (WaveSpeed provider configuration)

Severity: **P0 launch blocker (DEV)**. Owner account: project **141** (`ng.quantivarian.com`), brand-new trial registered through the live Turnstile flow.

## Symptom

Owner-triggered **Run Business Analysis** returned the customer-facing error:

> WaveSpeed pricing is not configured - billable trial execution is blocked.

Customers saw an internal provider/guard string; no generation occurred.

## Root cause (verified in the live DEV runtime, not inferred)

`/home/ubuntu/dev/app/.env` (the systemd `EnvironmentFile` of `growthforge-dev-api`) held only `ACTIVE_TEXT_PROVIDER=gemini` and `WAVESPEED_AI_API_KEY`. The trial path needs **`WAVESPEED_API_KEY`** (`getWavespeedApiKey()` in `lib/textProviderConfig.ts`) and **both** WaveSpeed prices (`getWavespeedCostRates()`), because the trial guard in `lib/aiJson.ts` is deliberately fail-closed when either rate resolves to 0.

- `WAVESPEED_API_KEY` - **absent** (the LLM text endpoint and the video endpoint use different variable names in this codebase).
- `WAVESPEED_COST_PER_MILLION_INPUT_TOKENS` / `..._OUTPUT_TOKENS` - **absent** (effective rates were 0).
- Effective model: default **`qwen/qwen3.7-flash`**, endpoint default `https://llm.wavespeed.ai/v1`.

## Official rate verification

- https://wavespeed.ai/llm/qwen/qwen3.7-flash → **$0.03 / 1M input tokens**, **$0.13 / 1M output tokens**.
- Independent live check: one `qwen/qwen3.7-flash` chat call returned `usage.cost = 2.536e-05` for `prompt_tokens=22`, `completion_tokens=190`. Recomputed with the published rates: `22×0.03e-6 + 190×0.13e-6 = 2.536e-05`. The provider's own billed cost matches the configured rates to the last digit.

## Fix applied

DEV `.env` (never committed): `WAVESPEED_API_KEY` set to the existing WaveSpeed account credential (same key as `WAVESPEED_AI_API_KEY`), `WAVESPEED_COST_PER_MILLION_INPUT_TOKENS=0.03`, `WAVESPEED_COST_PER_MILLION_OUTPUT_TOKENS=0.13`. Only `growthforge-dev-api` was restarted.

Financial protections preserved unchanged: `$0.09` target, `$0.11` soft restriction, `$0.14` hard ceiling, WaveSpeed-only trial routing (no Gemini substitution for trial, no arbitrary fallback pricing), transactional reservations, idempotent operation keys, and exactly-once reconciliation.

## Accounting audit - project 141

| Ledger | Result |
|---|---|
| `trial_text_spend` | no row (guard fired **before** any reservation) |
| `trial_text_operations` | no row (no reservation, no stranded state) |
| `platform_credit_transactions` | 0 rows |
| `plan_usage` | no row |
| `trial_usage` | **1 × `analysis`** - consumed by the failed attempt (**discrepancy found**) |
| `business_analysis` | row 620 `status=failed` placeholder (**artifact of the failed attempt**) |
| `activity` | stored `Analysis failed: WaveSpeed pricing is not configured - billable trial execution is blocked.` |

Corrections (project 141 only): deleted the unjustified `trial_usage(141, analysis)` row and the `status=failed` analysis placeholder row 620, and rewrote the activity description to the customer-safe wording `Analysis failed: Our AI service is temporarily unavailable. Please try again in a few minutes.` After the correction: 0 trial usage, 0 analysis rows, no spend/reservation rows, 1 project. **The owner can retry Run Business Analysis on project 141 immediately.**

## Customer-facing error handling (fixed in `0dccb6c`)

New `lib/aiCustomerError.ts`:

- `AI_SERVICE_UNAVAILABLE_MESSAGE = "Our AI service is temporarily unavailable. Please try again in a few minutes."`
- `AiServiceUnavailableError` logs the internal reason (provider name, missing env var, pricing guard) via pino and exposes only the generic message to callers.
- `toCustomerFacingAiError()` rethrows deliberate product messages (trial limit, soft-threshold, duplicate-operation) untouched and converts everything else.

`lib/aiJson.ts` now raises/transforms all provider, entitlement, pricing and guard failures through this policy, so route handlers (`res.json({error: err.message})`) and the `activity` ledger can never store internal detail.

Runtime proof on the deployed stack: with prices temporarily zeroed, `POST /api/projects/:id/analyze` returned **HTTP 422 `{"error":"Our AI service is temporarily unavailable. Please try again in a few minutes."}`**, and the journal recorded the internal detail (`AI service unavailable (internal detail kept server-side; customer receives generic message)`). Prices restored, `/api/readyz` back to `ready`.

## Deployment configuration validation (fixed in `0dccb6c`)

- `lib/runtimeReadiness.ts` - `checkRuntimeReadiness()` validates: token encryption key, trial text provider readiness (`text_trial_wavespeed`: key **and** pricing), paid active provider readiness, configured fallback readiness, video rendering prerequisites (`WAVESPEED_AI_API_KEY` + object storage bucket), and `TURNSTILE_ENABLED` ⇒ `TURNSTILE_SECRET_KEY`.
- `GET /api/readyz` - 200 `{status:"ready", checks:[...]}` or **503** `{status:"not_ready", ...}`. Reports env var **names only**, never values.
- `index.ts` logs `Runtime provider configuration ready` or `Runtime provider configuration INCOMPLETE - customer generation will fail until fixed` at every startup.
- `scripts/deploy-dev.sh` now fails the deploy (exit 6) unless `/api/readyz` answers `ready` - a deployment with a missing mandatory provider credential/price can no longer be declared healthy.

## Verification of the live deployed configuration (not mocked)

| Check | Result |
|---|---|
| `GET /api/healthz` | `{"status":"ok"}` |
| `GET /api/readyz` | `{"status":"ready"}` - `token_encryption`, `text_trial_wavespeed`, `text_paid_gemini`, `text_fallback_qwen`, `video_rendering`, `turnstile` all `ok:true` |
| Real trial Business Analysis (fixture project 142, real WaveSpeed HTTP 200, 29.0 s) | analysis `id=621 status=complete`, industry detected |
| Reservation → reconciliation | `reserved_usd=0.00062407` → `actual_usd=0.00033964`, `status=reconciled` |
| Ledger | `spent_usd=0.00033964`, `reserved_usd=0`, `reservation_count=1` |
| Cost math check | actual USD computed from returned token usage with the configured rates - consistent with the provider-billed `cost` field |

## Features sharing this provider configuration

All free-trial text generation funnels through `generateJson`/`generateJsonFast` → `runTextModel` → WaveSpeed (trial-locked), so the single env fix covers every listed feature:

| Feature | Code path | Trial provider |
|---|---|---|
| Business analysis | `routes/analysis.ts` (`/projects/:id/analyze`) | WaveSpeed via `aiJson` |
| Personas | `routes/analysis.ts` (`/projects/:id/personas`) | WaveSpeed via `aiJson` |
| Strategy | `routes/analysis.ts` (`/projects/:id/strategy`) | WaveSpeed via `aiJson` |
| Competitors / competitor report | `routes/competitors.ts` | WaveSpeed via `aiJson` |
| SEO strategy / blog / watchdog | `routes/seo-tools.ts`, `routes/seo.ts` | WaveSpeed via `aiJson` |
| Long-form content | `lib/contentGenerators.ts` | WaveSpeed via `aiJson` |
| Social posts / emails / ads / campaign reports | `routes/campaigns.ts` | WaveSpeed via `aiJson` |
| Forge AI agent chat | `routes/campaigns.ts` (`/projects/:id/agent/chat` → `classifyAgentIntent` + `performAgentAction`) | WaveSpeed via `aiJson` |
| Content calendar | `routes/calendar.ts` | WaveSpeed via `aiJson` |

Explicit non-members: `lib/dialogue.ts` (audio transcription + script improvement) calls Gemini directly, but those are paid-plan video/unlock paths (`video_blueprints`, `long_form_content`), never free-trial generation. Trial fail-closed routing (`resolveTextProviderChainForPlan("trial") === ["wavespeed"]`) is untouched.

## Production environment - read-only audit (no prod change made)

Prod: `/home/ubuntu/prod/app`, service `growthforge-prod-api` (active), DB `growthforge_prod` (isolated from `growthforge_dev`), apex `usegrowthforge.com` still serves the Coming Soon static block (Caddy does not proxy the API yet).

Same missing configuration - confirmed read-only:

| Prod dependency | State |
|---|---|
| `WAVESPEED_API_KEY` | **ABSENT** → trial text blocked on prod exactly as on DEV |
| `WAVESPEED_COST_PER_MILLION_INPUT_TOKENS` / `..._OUTPUT_TOKENS` | **ABSENT** |
| `WAVESPEED_AI_API_KEY` (video rendering) | **ABSENT** |
| `TURNSTILE_SECRET_KEY` / `TURNSTILE_ENABLED` | ABSENT (site will need the prod-hostname widget + rebuild before enforcement) |
| `GOOGLE_GENAI_API_KEY` | present (paid active text path defaults to `gemini`) |
| `TOKEN_ENCRYPTION_KEY`, `DEFAULT_OBJECT_STORAGE_BUCKET_ID` | present |
| `STRIPE_SECRET_KEY` | **stub** (`stub-no...`, len 19) - live commerce not enabled |
| `STRIPE_WEBHOOK_SECRET` | present (`whsec_1...`) - must match the live endpoint at launch |
| Deployed prod build | **older than the DEV candidate** - predates `/api/version` and `/api/readyz` |

Correction checklist and activation order: `docs/release/PRODUCTION_ACTIVATION_RUNBOOK.md`.
