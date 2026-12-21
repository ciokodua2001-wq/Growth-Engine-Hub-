# GrowthForge deployment, monitoring, backup, restore and rollback

DEV only. No production modifications, real payments, customer communications or billable benchmarking.

## Deployment

1. Confirm `HEAD` is the intended release candidate (`git log -1 --oneline`).
2. Apply database migrations from `lib/db/migrations` against the target environment.
3. Build the API (`artifacts/api-server`) and web app (`artifacts/growthforge`).
4. Restart the API process only after the build succeeds.
5. Smoke-check authenticated health: login, project list, one trial generation with mocked providers in DEV.

## Monitoring

- Trial AI expenditure: `trial_text_spend` + `trial_text_operations` (WaveSpeed only).
- Paid AI expenditure: `platform_credit_transactions.provider` (`wavespeed` vs `google-genai`).
- Campaign builder: `campaign_reservations.status` (`reserved` / `finalized` / `released`).
- Soft trial threshold `$0.11`, hard ceiling `$0.14`. Alert if any trial row exceeds the ceiling.

## Backup

- Logical dump of Postgres (schema + data) before each candidate deploy.
- Keep the previous API build artifact and the matching git SHA.

## Restore

1. Stop writers.
2. Restore the dump taken immediately before the failed deploy.
3. Check out the previous SHA and rebuild.
4. Confirm trial spend ledgers and campaign reservations are consistent.

## Rollback

- Prefer a full SHA rollback over cherry-picks.
- Do not reverse WaveSpeed provider attribution rows; historical `google-genai` rows stay as written.
- Stale `reserved` trial or campaign rows are recovered by exactly-once reconcilers; do not manually replay billable provider calls.

## Idempotency after restart

- Trial operations are keyed by account + workspace + kind + content hash.
- Interrupted reservations release without repeating an uncertain provider execution.
- In-flight campaign builds are protected from stale-reservation recovery.

## Candidate cutover blockers

- Confirm the exact owner-provided overlay patch and logo files are present before visual acceptance; none were present in `attached_assets` at the last audit.
- WaveSpeed FLUX Schnell is retired. Candidate images use WaveSpeed FLUX 3.1, whose 1K fast tier is $0.015. Ensure the request explicitly selects `mode: "fast"` and 1K before any paid DEV smoke; otherwise the default quality tier costs $0.03/image and the trial ledger would understate spend.
- DEV service endpoints/process and fresh API/storage credentials must be supplied/verified before deployment. Never use production.
- Stripe card-entry test must use provider test-mode credentials, demonstrate no customer charge, and remove the temporary payment method immediately afterward. No test keys are committed or inferred from `.env.example`.
