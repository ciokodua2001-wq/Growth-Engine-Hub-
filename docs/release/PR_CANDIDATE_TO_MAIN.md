# Draft PR — `dev/customer-content-integrity` → `main`

Status: **draft description only — not opened, not merged.** No GitHub CLI/token was available on the build host.

## Title
Candidate release: customer content integrity, paid fulfillment correction and pack validation unification

## Summary
- Corrects customer-content integrity defects and placeholder whitepapers, keeps report content project-specific.
- Fixes paid fulfillment recovery: verified-but-unapplied Stripe events return retryable 503; pack credit and subscription activation no longer swallow failures; wallet allocation fails closed; pack credits never overwrite wallet plan.
- One authoritative pack-checkout validator (`artifacts/api-server/src/lib/packCheckoutValidation.ts`) shared by webhook and authenticated verify: customer ownership, approved bundle, paid+complete, USD commercial price; Adaptive Pricing presentment ignored.
- `plans.tsx` confirmation states (verifying/processing/activated/sign-in required/account mismatch/failed/timeout) and subscription loading independent of checkout return.
- Sandbox/commercial catalog text aligned to approved allowances; seed script matches the five current packs.
- DEV evidence: full backend regression 778 passed / 8 skipped / 0 failed; API and web typechecks clean; DEV deployed and verified at `b93fab4`.

## Verification
- `pnpm --filter @workspace/api-server run typecheck` / growthforge equivalent (tsc --noEmit) — clean.
- `vitest run` in `artifacts/api-server` — 79 files passed, 7 skipped; 778 tests passed, 8 skipped.
- DEV: `/api/version` = `b93fab4`, `/api/healthz` = ok; genuine Sandbox $19/$45/$249 payments reconciled; Starter 540s/36bp; Growth 750s/50bp with white-label eligibility.

## Environment / release notes
- No production changes, no live payments, no merge into `main`.
- Prod Stripe product descriptions still carry older promotional wording — owner review required before prod change.
- Owner-controlled gates before production activation: interactive 3DS, Turnstile keys, PDF page-level visual sign-off, explicit owner authorization.

## Open as draft (when `gh` is available)
```
gh pr create --base main --head dev/customer-content-integrity --draft \
  --title "Candidate release: customer content integrity and paid fulfillment corrections" \
  --body-file docs/release/PR_CANDIDATE_TO_MAIN.md
```
Merge dry-run locally: `git fetch origin && git merge-base --is-ancestor origin/main HEAD && git merge-tree --write-tree origin/main HEAD` (clean as of `b93fab4`).

---

## Addendum 2026-12-24 — P0 trial provider fix + release hardening

New commits on `dev/customer-content-integrity` (pushed to origin):

- `0dccb6c` — customer-safe trial AI errors + mandatory provider readiness gate.
- `c67dc0c` — tests assert the customer-safe contract; docs: P0 incident record, production activation runbook, privacy redaction, acceptance evidence.

### What changed for reviewers
- `lib/aiCustomerError.ts` (new): one generic customer message (`AI_SERVICE_UNAVAILABLE_MESSAGE`); `AiServiceUnavailableError` keeps the internal reason in server logs; deliberate product budget messages (trial limit / soft threshold / duplicate operation) pass through untouched.
- `lib/aiJson.ts`: entitlement, pricing-guard and provider failures are wrapped; no internal provider/pricing/guard string can reach an HTTP response or the `activity` feed.
- `lib/runtimeReadiness.ts` (new) + `GET /api/readyz` + startup log: validates token encryption key, trial WaveSpeed key **and** pricing, paid active provider, fallback provider, video prerequisites, Turnstile secret when enabled. Reports env-var names only.
- `scripts/deploy-dev.sh`: deploy fails (exit 6) unless `/api/readyz` reports `ready`.
- `middlewares/devAccess.ts`: `/readyz` allowlisted (like `/healthz`).
- Tests: new `aiCustomerError.test.ts`; `textProviderDispatch`, `textProviderFailover`, `trialBudget.integration` updated to assert the masked message + `internalReason`.

### Evidence
- DEV live: `/api/readyz` = `ready` (six checks); real trial Business Analysis via WaveSpeed `qwen/qwen3.7-flash` HTTP 200 in 29 s; reservation `$0.00062407` reconciled to `$0.00033964`; provider-billed `usage.cost` matches the configured $0.03/$0.13 rates exactly.
- Masking proof on deployed stack: prices zeroed → HTTP 422 with the generic message, internal detail only in the journal; prices restored, `readyz` back to `ready`.
- Project 141 (owner's new trial): unjustified `trial_usage(analysis)` row, failed analysis placeholder and internal-string activity entry corrected; project clean for owner retry.
- Webhook: DEV endpoint cleanly re-provisioned (same URL/events, fresh secret as **primary**) after finding the stale primary made `stripe-replit-sync` skip genuine deliveries; genuine metadata-probe events verified `pending_webhooks=0`, mirror row updated, no signature/alternate warnings; boundary transitions verified via `/api/auth/me`.
- Production: read-only audit only (`/home/ubuntu/prod/app`); same gaps + stub Stripe key + older build. Checklist in `PRODUCTION_ACTIVATION_RUNBOOK.md`.

### Skipped suites (8 tests / 7 files, intentional env gates)
| Suite | Gate | Why skipped in CI default run |
|---|---|---|
| `textProviderBenchmark.test.ts` (2 tests) | `RUN_TEXT_PROVIDER_BENCHMARK=1` | live paid provider benchmarking (Qwen vs Gemini) — never billable by default |
| `stripeSimulatedAccounting.acceptance.test.ts` (1 test) | `STRIPE_ACCEPTANCE=1` | simulated accounting integration against seeded fixture state |
| `src/acceptance/customerJourney, finishJourney, quotaCheck, recoverPaidUpgrade, diagnoseUpgrade` (5 tests) | `GF_ACCEPTANCE=1` | live acceptance scripts bound to named DEV fixtures |

### Verification
- Full backend vitest suite: **3 consecutive clean runs** (figures recorded in `PRELAUNCH_SIGNOFF.md` §10).
- `tsc --noEmit` (API) clean; web typecheck clean; DEV candidate deployed and verified with `/api/version`, `/api/healthz`, `/api/readyz`.

### Still owner-dependent / not in this PR
- Opening this draft PR (no GitHub token on the build host) and merging to `main` (owner decision).
- Production env/Stripe live key/cutover per `PRODUCTION_ACTIVATION_RUNBOOK.md`.
- Remaining owner payments (Creator Pack, hosted subscription retest) and the 3DS browser interaction.
