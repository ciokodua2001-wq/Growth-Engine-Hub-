# GrowthForge - Pre-launch sign-off (candidate 68c2602, DEV only)

No production change, no merge to main, no live payment, no Agency commerce enabled.

## 1. Engineering status: COMPLETE

| Item | Result | Evidence |
|---|---|---|
| Strict pack validation | Done | `packCheckoutValidation.ts` requires integer-only bundle metadata (`^[1-9][0-9]*$`), `mode=payment`, explicit `status=complete`, `payment_status=paid`, USD commercial currency and exact catalogue amount; missing/malformed mode/status/payment_status/currency/amount_total returns `malformed_session` and is never credited (webhook 503). |
| Regression tests | Done | `webhookFulfillmentRecovery.test.ts` 4/4 (exactly-once credit; 503 then one activation; price/currency/ownership rejection; 10 malformed-field variants rejected + unpaid/open sessions acknowledged without credit). `withdrawPendingState.test.ts` 1/1. |
| Billing boundary defect | Found and fixed | `POST /stripe/subscription/withdraw-pending` synced the pre-withdrawal subscription object, writing `cancelAtPeriodEnd=true` back and advancing `lastStripeEventAt` past the corrective webhook. Now re-retrieves after withdrawal. Regression test fails on the old code, passes on the fix. |
| Final regression | Pass | 80 test files passed / 7 skipped (87); 780 tests passed / 8 skipped / 0 failed. |
| Typechecks | Pass | API `tsc --noEmit` and GrowthForge web `tsc --noEmit` clean. |
| Build + deploy | Pass | DEV rebuilt and restarted: `/api/version` = `68c2602`, `/api/healthz` = ok. |

## 2. Application-linked billing-boundary acceptance (Growth fixture, project 140)

Performed live against DEV after the fix, without any new payment:

- Downgrade boundary: `POST /api/stripe/checkout` with the Starter price returned `direction: downgrade`, `effectiveAt: 2027-01-23T22:39:24Z` (current period end), server quotation + 6 capacity-preview rows, no subscription change and no Checkout payment session.
- Cancellation boundary: `POST /api/stripe/subscription/cancel` → `cancelAtPeriodEnd: true`, `activeUntil: 2027-01-23T22:39:24Z`; plan stayed `growth/active` with 750s still available through the paid period.
- Withdraw boundary: `POST /api/stripe/subscription/withdraw-pending` → `withdrawn: true`; `/api/stripe/subscription` now returns `cancelAtPeriodEnd: false`, `plan: growth`, `status: active`, same `periodEnd`, capacity 750s / 0 purchased unchanged.
- The earlier stale `cancelAtPeriodEnd=true` (caused by the defect above while Stripe already had `false`) was repaired through `GET /api/stripe/subscription?reconcile=1` and verified `false`.
- Renewal boundary: accepted genuine $249 renewal evidence preserved; renewal/downgrade/proration suites pass unchanged.

## 3. Branded PDF inspection (all four report types)

Automatic geometry + pixel inspection of the six rendered documents (no defects found; nothing to correct):

| Document | Pages | Findings |
|---|---|---|
| `website-analysis.pdf` | 1 | No text overlap/clipping; footer band y=819.9-826.4, right edge 535; "Page 1 of 1"; logo pixels present at x=60-200 header; content/footer gap 456pt |
| `strategy.pdf` | 1 | Same checks clean; gap 300pt |
| `competitor-report.pdf` | 1 | Same checks clean; gap 562pt |
| `campaign-report.pdf` | 1 | Same checks clean; gap 549pt |
| `acceptance/dense-strategy-light.pdf` | 3 | Sequential "Page 1/2/3 of 3", footer band consistent on every page, gaps 69/89/643pt, no overlaps |
| `acceptance/dense-strategy-dark.pdf` | 3 | Same checks clean |

Method: `pdftotext -bbox-layout` word-box analysis (overlap, safe-area clipping, footer position, pagination) plus `pdftoppm` render and pixel-diff of the logo region; rendered page images written to `artifacts/api-server/tmp-pdfs/visual/` (`website-analysis-1.png`, `strategy-1.png`, `competitor-report-1.png`, `campaign-report-1.png`, dense strategy pages). Human eyeballing of those PNGs remains an optional final confirmation, not an open defect.

## 4. Protected DEV account inventory

See `docs/release/DEV_ACCOUNT_INVENTORY.md` - all 24 accounts classified (Owner 1, Owner-adjacent gmail 4, Credit-bearing acceptance 5, Billing-associated 8, Disposable trial 6) with billing associations and proposed dispositions. No deletions were performed in this turn; ambiguous records preserved.

## 5. Turnstile - activation plan (owner-provisioned keys; currently OFF)

Current state: middleware (`src/middlewares/turnstile.ts`), client widget (`components/TurnstileField.tsx`, loads `challenges.cloudflare.com/turnstile/v0/api.js` only when a site key is present) and `turnstile.test.ts` exist. DEV has **no** `TURNSTILE_SECRET_KEY` and the web bundle has **no** `VITE_TURNSTILE_SITE_KEY`, so enforcement is intentionally disabled.

Exact secure configuration:
1. Cloudflare dashboard → Turnstile → add widget with hostname `dev.usegrowthforge.com` (and separately `usegrowthforge.com` / `www.usegrowthforge.com` for production) → obtain Site Key and Secret Key.
2. DEV API service environment (systemd env file, never committed, never logged): `TURNSTILE_SECRET_KEY=<secret>`, `TURNSTILE_HOSTNAMES=dev.usegrowthforge.com`, and keep `TURNSTILE_ENABLED` unset/false at first.
3. Rebuild the web artifact with `VITE_TURNSTILE_SITE_KEY=<site key>` baked in (it is a build-time value), redeploy, and confirm the widget renders on `/sign-in`, `/sign-up`, `/forgot-password` with actions `login`, `signup`, `password-reset`.
4. Only then set `TURNSTILE_ENABLED=true` and restart the DEV API; verify signup/login/reset succeed with a token and that a missing, wrong-action, wrong-hostname, expired or reused token is rejected; verify Google OAuth is unaffected.
5. Rollback: set `TURNSTILE_ENABLED=false` and restart (existing accounts are never locked out by the flag itself).

## 6. Interactive 3DS - exact browser interaction required from the owner

3DS cannot be completed autonomously (cardholder challenge in a browser). In Stripe **Sandbox** only:
1. Sign in at https://dev.usegrowthforge.com with the account to test (do not use the owner's Agency account).
2. Open `/plans`, choose Starter or Get-Going, click the plan's checkout button (hosted Stripe Checkout opens).
3. Enter test card `4000 0025 0000 3155` (3DS required, succeeds), any future expiry, any 3-digit CVC, any cardholder name.
4. Click **Pay**. The 3DS challenge dialog appears - click **Complete** (if a code is requested, enter `123456`).
5. You are returned to `/plans?checkout=success&session_id=...`. Expected: "Confirming your subscription" → "Subscription activated!", or "Payment received - activating your plan..." followed by activation once the webhook settles. Never "do not pay again" loop or a mismatch banner.
6. Negative check (optional): card `4000 0000 0000 3063` (3DS required, authentication fails) should leave the account on its previous plan and show a failure/timeout message, with no credit or activation.
7. Tell me when done and I will verify webhook delivery, ledger/activation state and that the plan/pack landed exactly once.

## 7. Outstanding items

- Engineering defects: **none known** on candidate `68c2602`.
- Owner-controlled activation: run the 3DS browser step above; provision Turnstile keys; decide disposition of the 4 owner-adjacent gmail accounts; approve removal of the 6 disposable + 8 billing-associated fixtures; open the draft PR (`docs/release/PR_CANDIDATE_TO_MAIN.md`); explicitly authorise production activation (main merge, prod webhook destination/secret, prod deploy).
- Non-blocking: page-level human eyeball of the rendered PDF PNGs; production Stripe product descriptions still carry older marketing copy.

## Update 2026-12-24 (candidate 29da75d)

- **Stripe webhook provisioning defect fixed.** `initStripe()` called `stripe-replit-sync.findOrCreateManagedWebhook()` on every boot, creating a second all-events endpoint (`we_1UpyeAGfF1AjsQ4BUexn5Q5B`, `metadata.managed_by=stripe-sync`) alongside the curated 10-event DEV endpoint. Its signing secret was unknown to the app, so every event was delivered twice and the duplicate's deliveries failed signature verification (88 `StripeSignatureVerificationError` entries in the journal) and kept retrying. Auto-provisioning is now gated behind `STRIPE_SYNC_MANAGED_WEBHOOK=true` (default off), the duplicate endpoint and its `stripe._managed_webhooks` row were deleted, and after deploy of `29da75d` the log shows "Stripe managed webhook auto-provisioning disabled (manual endpoint only)", one endpoint remains (`we_1UpyJKGfF1AjsQ4BF37dBx63`), and zero signature errors have been logged since.
- **Turnstile:** enforcement remains ON. Widget rendering was confirmed (closed-shadow-root iframe with the correct sitekey/hostname, OCR "Verify you are human"); interactive verification shows "Verifying…/Verification failed" in this automated browser and issues no token, so valid-token flows still need the owner's browser. See `TURNSTILE_ACTIVATION.md`.
- **Privacy cleanup:** 6 disposable trial fixtures removed (see `DEV_ACCOUNT_INVENTORY.md`); 18 DEV accounts remain; 6 owner projects, 6 purchase-ledger rows and both paying fixtures verified intact.
- **Regression:** full backend suite 780 passed / 8 skipped / 0 failed (80 files); API and web typechecks clean; DEV deployed at `29da75d` with `/api/healthz` ok.


## 7. Owner browser acceptance — Turnstile registration (2026-12-24, LIVE)

- Owner registered a brand-new trial account on `https://dev.usegrowthforge.com` through enforcement-on Turnstile, passed the challenge and reached the dashboard. Account preserved as owner-adjacent (`owner-alias-F [redacted]`), owning project 141. Recorded in `TURNSTILE_ACTIVATION.md`.
- First customer action (Run Business Analysis) then failed with an internal provider string — the P0 below. It was fixed, the accounting was corrected and the owner was notified that project 141 is ready for retry.

## 8. P0 — free-trial provider configuration (fixed, candidate `0dccb6c`)

- Root cause and evidence: `INCIDENT_2026-12-24_TRIAL_PROVIDER_CONFIG.md`. DEV was missing `WAVESPEED_API_KEY` and both `WAVESPEED_COST_PER_MILLION_*` prices; official `qwen/qwen3.7-flash` rates `$0.03/$0.13` were verified against the provider's own billed `usage.cost`.
- Guard and financial protections unchanged ($0.09 / $0.11 / $0.14, WaveSpeed-only trial routing, transactional reservations, idempotency, reconciliation).
- Project 141 audit: no reservation/spend/credit rows were created; the blocked attempt had consumed 1× `trial_usage(analysis)` and written a failed placeholder + an internal-string activity entry — all three corrected. Project 141 is clean and ready for the owner's retry.
- Customer-facing errors: generic temporary-unavailability message; internal detail logged server-side only (proved on the deployed stack with prices temporarily zeroed → 422 generic message + journal detail).
- Deployment gate: `/api/readyz` + startup readiness log + `deploy-dev.sh` exit 6 unless `ready`. Live DEV: `{"status":"ready"}` with all six checks ok.
- Real provider verification: live trial Business Analysis (fixture project 142, WaveSpeed HTTP 200, 29 s) → analysis complete; reservation `$0.00062407` reconciled to `$0.00033964`; spend ledger exact.
- Shared providers: analysis, personas, strategy, competitors, SEO, content, social posts, emails, ads, campaigns, calendar and Forge AI all route through `aiJson` → WaveSpeed on trial (table in the incident doc). Paid-only video/transcription paths are not trial features.
- Production: read-only audit found the same gaps (no WaveSpeed key/prices, no video key, no Turnstile, Stripe key is a stub, older build). Checklist: `PRODUCTION_ACTIVATION_RUNBOOK.md`. **No production change was made.**

## 9. Genuine signed webhook delivery after the provisioning correction (2026-12-24)

- Found: the DEV primary `STRIPE_WEBHOOK_SECRET` no longer matched the live endpoint's signing secret, so `stripe-replit-sync` silently skipped every genuine delivery ("verified with an alternate signing secret") while our own handlers still ran.
- Fixed by re-provisioning the DEV webhook endpoint cleanly (same URL, same 10 events, fresh secret) and installing the new secret as the **primary**; secondary removed. Old endpoint `we_1UpyJK…` deleted; new endpoint `we_1Uq20l…`.
- Verified with genuine Stripe events (metadata probes on fixture subscription `sub_1UpxLuGf…`): `pending_webhooks = 0`; no "alternate secret"/signature errors after the swap; the `stripe.subscriptions` mirror updated (`_updated_at` advanced, metadata synced) — sync now processes deliveries; probe metadata cleaned up.
- Boundary acceptance on the same fixture via `/api/auth/me`: baseline growth/active; cancel → growth active `cancelAtPeriodEnd true`; withdraw → `false`; past_due within 72 h → growth; past_due beyond grace → `ineligible`; restore → growth; scheduled cancel at period end reached → `ineligible`; restore → growth; `cancelled` → `ineligible`; restored → growth. Ledger rows unchanged (1), wallet 0; fixture restored to active/`cancel_at_period_end=false`.

## 10. Final regression + deploy evidence (candidate `c67dc0c`, DEV)

- Three consecutive full API suite runs: **785 passed / 8 skipped / 0 failed** each (81 files passed / 7 skipped of 88), durations 109.3 s, 105.5 s, 102.9 s.
- 8 skipped tests are env-gated and intentional: `textProviderBenchmark` (2, `RUN_TEXT_PROVIDER_BENCHMARK=1` — live paid providers), `stripeSimulatedAccounting.acceptance` (1, `STRIPE_ACCEPTANCE=1`), `src/acceptance/*` (5, `GF_ACCEPTANCE=1` — live journey scripts on named fixtures).
- First run after the fix surfaced 11 failures in 3 files, all caused by tests asserting the *old* internal error strings; they were updated to assert the customer-safe contract (generic `message` + `internalReason` diagnostic), after which all runs are clean.
- Typechecks: API `tsc --noEmit` clean; web `tsc --noEmit` clean.
- DEV deploy of `c67dc0c` verified: `/api/version` commit matches, `/api/healthz` ok, `/api/readyz` `{"status":"ready"}`.

## 11. Canonical closure check (2026-12-24, DEV)

- Working tree clean; `HEAD` == `origin/dev/customer-content-integrity` == the commit this file lands in.
- No dependency/lockfile drift against `main`: `git diff main...HEAD -- pnpm-lock.yaml package.json artifacts/*/package.json lib/*/package.json` → empty.
- API build checksum (DEV `artifacts/api-server/dist/index.mjs`, candidate `cc3fd56`): `sha256 0e411c38ee42f73be2429c9f4b602cf87a15d55c7d6116dd5efc87fef8218329`.
- DEV live: `/api/version` commit == deployed candidate, `/api/healthz` ok, `/api/readyz` `ready` (six checks true); project 141 clean (0 trial usage / 0 analyses / 0 reservations / 0 spend, safe activity text).
- Production verified untouched read-only: `growthforge-prod-api` last started **2026-12-20 06:41:55 UTC**; `/home/ubuntu/prod/app/.env` mtime **2026-12-20 06:41:55** — no production write occurred in this programme.
- Blocked on owner only: (1) opening/merging the draft PR (no GitHub token/CLI exists on this host; body ready in `PR_CANDIDATE_TO_MAIN.md`), (2) owner's live retry on project 141, (3) production activation per `PRODUCTION_ACTIVATION_RUNBOOK.md`, (4) remaining owner payments / 3DS browser interaction.
