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
