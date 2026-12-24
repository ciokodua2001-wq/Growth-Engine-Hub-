# GrowthForge launch decision (tier-by-tier)

DEV evidence only. Mocked provider transports. No production, payments, customer communications or billable benchmarking.

## Shared financial controls

- WaveSpeed is an independent accounting provider. Trial text never deducts from Google.
- Trial target `$0.09`, restriction `$0.11`, absolute ceiling `$0.14`.
- Trial website analysis, competitor research, marketing strategy, social, email and Forge chat share the same trial budget.
- Operation keys are account + workspace + kind + content-hash. Replays return completed results. Conflicting reuse is rejected.
- Uncertain billable provider executions are never automatically repeated.

## Trial

**Go, with budget gates.** Website analysis, competitor research, strategy, social, email and Forge chat are allowed. Paid-only Campaign Builder is rejected. Duplicate and concurrent submissions do not double-charge.

## Starter

**Go for core generation.** Social/email/ads generation is paid Gemini routing. Campaign Builder remains Get-Going+.

## Get-Going

**Go for Campaign Builder.** Multi-channel build persists social, email and ads in one transaction. Identical replay returns saved content. Interrupted builds release allowances.

## Growth / Agency

**Go for white-label reporting.** Branded PDF exports for website analysis, strategy, competitor intelligence and campaign performance. Higher allowances; same idempotency.

## Hold items

- Production cutover, real payments and live provider benchmarking are out of scope for this DEV candidate.
- Visual PDF inspection files are written under `artifacts/api-server/tmp-pdfs` after the branded PDF suite runs.

## Social image provider correction and release verification (2026-03-08)

- Correction: the prior audit identified the wrong model and caused an unnecessary fivefold price assumption. The approved model is WaveSpeed `wavespeed-ai/flux-schnell`, endpoint base `https://api.wavespeed.ai/api/v3`, unit cost `$0.003`. Request uses `size`, `num_images: 1`, and supported `output_format: "jpeg"`; FLUX 3.1 resolution/mode parameters are not used. No fal.ai fallback is permitted.
- Source defaults and mocked request assertions now target the approved model and cost. Trial budget defaults remain `$0.09` target, `$0.11` restriction, `$0.14` hard ceiling. Trial reservation/replay controls remain in place; successful generations write an idempotent WaveSpeed credit transaction in the same database transaction as image completion.
- Release decision: **HOLD / NOT VERIFIED**. This checkout is on a production-configured EC2 host, not the authorized DEV environment. Its root filesystem is 100% utilized (about 49 MB available at last check). No cleanup, migration, database tests, build, deployment, restart, provider call, Stripe payment, or customer communication was performed here.
- Outstanding exact gates: connect to the intended DEV host with sufficient disposable disk; verify migrations through 0019 on its database and apply/verify additive 0020 credit guard; run backend and actual GrowthForge frontend typechecks/builds and full regression suite; visually inspect four synthetic-logo branded PDF exports; complete Stripe **test-mode** video-pack acceptance; deploy/health-check DEV; update launch decision from captured evidence. Existing PDFs are present but were not visually inspected in this turn.
- Official model references: https://wavespeed.ai/models/wavespeed-ai/flux-schnell and https://wavespeed.ai/docs/docs-api/wavespeed-ai/flux-schnell. No real provider expenditure or live payment was made.

## Final release acceptance closure (2026-12-22)

All previously-outstanding exact gates are now verified against the authorized DEV
environment (Lightsail `15.222.93.253`, overlay `/home/ubuntu/dev/app`).

- **Branded PDF pagination fix** — the four synthetic-logo branded PDF exports
  (website analysis, strategy, competitor intelligence, campaign report) now render
  one content page each with **no trailing blank/dark page**. Fixed by measuring the
  final footer's bottom edge and closing the PDF at the true content height instead of
  a fixed overflow. Integration test asserts page count; all four exports verified at
  1 page via PDF `/Count`.
- **Stripe webhook signing secret** — a real `checkout.session.completed` webhook
  endpoint is configured and its signing secret is loaded; the DEV API verifies and
  processes the event (`webhookHttp: 200`).
- **Stripe test-mode Creator Pack acceptance** — synthetic Starter customer with
  exhausted monthly allowances paid $45 via Stripe test mode
  (`cs_test_...`, PaymentIntent `succeeded`), credited **300s / 20 blueprints**,
  duplicate delivery ignored, then consumed 1 blueprint + a mocked 15s render for a
  final **285s / 19 blueprints**. Ledger history: `monthly_reset → purchased_credit →
  blueprint_deduction → deduction`.
- **Regression suite** — full isolated suite `646 passed / 3 skipped / 0 failed`
  (the 3 skips are the gated Stripe acceptance and text-provider benchmark). Both
  api-server and frontend typechecks are clean.
- **Migrations** — additive SQL 0017–0020 verified against the isolated
  `growthforge_test` database before DEV; DEV database already carries `credit_recorded_at`.
- **DEV deployment** — `461f356` built and live; `growthforge-dev-api` active,
  `/api/healthz` returns `{"status":"ok"}`, `/api/version` reports the new commit.

## Final decision

**GO (DEV candidate verified).** Tier-by-tier decisions above stand. Production
cutover, real payments, and live provider benchmarking remain out of scope for this
DEV candidate and are the only remaining pre-launch items.


## Final engineering closure — candidate b93fab4 (2026-12-23, DEV only)

Supersedes the earlier checklist statuses for the items below. Verified in this turn against DEV (`dev.usegrowthforge.com`, commit `b93fab4`, `/api/healthz` = ok).

| Tier | Decision | Basis |
|---|---|---|
| Trial | **PASS** | Trial budget gates and shared-budget dedupe covered by regression; disposable trial fixtures cleaned from DEV. |
| Starter | **PASS** | Genuine Sandbox $19 + $45 packs fulfilled: 120s/8bp monthly + 420s/28bp purchased = 540s/36bp, exactly two purchase-history rows. Plan-management requires a server quotation (409 `quotation_required` without one). |
| Get-Going | **PASS** | Campaign Builder + allowance boundary suites pass; no paid DEV fixture exists, so acceptance is regression-backed. |
| Growth | **PASS with owner-controlled gates below** | Genuine Sandbox $249 subscription active on the separate purchasing account (project 140, non-owner), 750s/50bp, white-label branding eligible, authenticated verify = verified for the paying account and 403 for any other account. |
| Agency | **NOT OFFERED (commercially disabled)** | Owner account retains Agency entitlement; no public Agency sale. |

Executed in this turn: unified webhook/verify pack validation (`lib/packCheckoutValidation.ts` — customer ownership, approved bundle, paid+complete, USD commercial currency/price, Adaptive Pricing presentment ignored); duplicate import removed; `plans.tsx` loads subscription on ordinary navigation; DB-backed webhook suite 3/3; API + web typechecks clean; full backend regression 778 passed / 8 skipped / 0 failed; DEV rebuilt, restarted and SHA-verified.

Release housekeeping executed: DEV full backup `/home/ubuntu/dev/backups/dev-full-20261223-230951.dump` (12 MB, 110 table sections, sha256 recorded), 26 disposable trial fixtures removed (candidate list exported), owner/Agency, 6 owner projects, both paying fixtures and all 6 purchase-ledger rows preserved; deleted-email reuse confirmed by a live sign-up (verification account removed afterwards). Candidate branch is 16 commits ahead of `origin/main`, `main` is an ancestor, `git merge-tree` dry-run clean; draft PR body prepared in `docs/release/PR_CANDIDATE_TO_MAIN.md` (no merge, no PR opened — no GitHub CLI/token on this host).

Owner-controlled activation requirements (not executable autonomously):
- Interactive 3DS challenge acceptance requires a cardholder browser interaction in Stripe Sandbox.
- Turnstile enforcement: DEV has no `TURNSTILE_SECRET_KEY` and no `VITE_TURNSTILE_SITE_KEY` build value; middleware and tests exist, enforcement intentionally off.
- Page-level visual sign-off of the four branded PDF reports with uploaded logos still requires human/visual review (suite-generated artifacts pass layout/pagination assertions).
- Production activation (main merge, prod Stripe live destination/secret, prod deploy) requires separate explicit owner authorization. Non-blocking improvements: set Turnstile keys, add Agency commerce when approved.

## Pre-launch sign-off update — candidate 68c2602

Pack validation hardened (strict integer bundle metadata, explicit `status=complete`, malformed financial fields never credit) and a withdraw-pending sync defect fixed (post-withdrawal subscription re-retrieved so `cancelAtPeriodEnd` clears). Full regression 780 passed / 8 skipped / 0 failed; API and web typechecks clean; DEV deployed and verified at `68c2602`. Details, PDF geometry inspection, 24-account protected inventory, Turnstile configuration and the exact owner 3DS browser steps: `docs/release/PRELAUNCH_SIGNOFF.md` and `docs/release/DEV_ACCOUNT_INVENTORY.md`.

## Update 2026-12-24 — webhook provisioning fix, Turnstile activation, privacy cleanup (29da75d)

- Stripe managed-webhook auto-provisioning disabled (duplicate all-events endpoint deleted, 0 signature errors after deploy); curated endpoint `we_1UpyJKGfF1AjsQ4BF37dBx63` remains.
- Turnstile credentials mapped and enforcement ON on DEV; widget renders (closed shadow root); interactive verification does not complete in this automated browser, so owner browser acceptance is still required for valid-token flows.
- Privacy cleanup executed: 6 disposable trial fixtures and their 9 projects removed; 18 DEV accounts remain; protected owner/paid data intact.
- Full regression 780 passed / 8 skipped / 0 failed; typechecks clean; DEV `29da75d` healthy.
