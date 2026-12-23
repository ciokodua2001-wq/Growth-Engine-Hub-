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

## Final commercial acceptance checklist — DEV only

- [ ] Require accepted candidate SHA, clean tree, unchanged `main`, and positive health/version evidence. Preserve the immediately previous API **and** web artifacts and systemd configuration. Use the DEV deploy target only; do not use a deploy helper that swallows migration errors as evidence that migrations succeeded. Verify the target database name and expected migration/table state explicitly.
- [x] Current-schema encrypted Wasabi backup downloaded and inspected; isolated PostgreSQL restore rehearsal verified the renewal marker, wallets and protected owner. Do not restore over a running system.
- [ ] Verify Stripe Sandbox destination URL, subscribed events, and matching signing secret for each active endpoint before enabling release. Replay genuine Stripe events from the Sandbox Dashboard; require accepted signatures, account-specific ledger records, and customer-visible confirmation. Never bypass signature verification or seed purchases manually. Confirm retry idempotency, including after fixture consumption.
- [ ] Verify DEV-only Turnstile before enabling it: use the existing widget, confirm `dev.usegrowthforge.com`, build with `VITE_TURNSTILE_SITE_KEY`, and provision the matching `TURNSTILE_SECRET_KEY` in the DEV API service. Pin `TURNSTILE_HOSTNAMES=dev.usegrowthforge.com`; leave `TURNSTILE_ENABLED` off until both keys are installed and the client widget is present. Verify signup/login/reset, wrong action/hostname/expired or reused token rejection.
- [ ] Verify business smoke gates: hosted Growth activation, pack history and balances, app-linked billing boundaries, 3DS, and PDF page-level visual sign-off. No paid providers and no production credentials.
- [ ] During rollout, check health/version, login, projects, four exports, webhook signature errors, paid events without ledger entries, duplicate credits, job error rate and backup age. Halt on any bad SHA, authentication lockout, financial event rejection, missing paid entitlement, or repeat credit.
- **Rollback:** Stop further rollout, keep the webhook backlog intact, restore prior paired API/web artifacts by SHA, and verify health/version/auth and persistence. For Turnstile lockout turn off enforcement in DEV first. Do not roll back Stripe records, delete ledger rows or replay without checking idempotency. Database restore requires a separately approved incident plan, paused writers, and Stripe-to-ledger reconciliation for all events after the snapshot.

## Final DEV verification and production promotion path (candidate b93fab4)

Verified this turn: DEV `growthforge-dev-api` restarted via `scripts/deploy-dev.sh`; `/api/version` returned `{"commit":"b93fab4",...}`; `/api/healthz` returned `{"status":"ok"}`; full backend regression 778 passed / 8 skipped / 0 failed; API and web `tsc --noEmit` clean.

### Production promotion (only after explicit owner authorization; never merged into main here)
1. Preserve current prod: `scripts/backup-prod-db.sh` (or the AWS prod backup path) — verify restore list and checksum before any deploy. Keep the previous API and web artifacts + systemd unit.
2. Confirm prod Stripe live destination URL, subscribed events, and that the running service verifies that exact signing secret (`STRIPE_WEBHOOK_SECRET` / secondary). Never reuse a Sandbox secret in production and never bypass signature checks.
3. Deploy with the same sequence as DEV (build API, build web, restart service, poll `/api/version` for the candidate SHA and `/api/healthz` = ok). Capture both outputs as the deploy record.
4. Post-deploy smoke (read-only, no live payment): login, owner projects intact, plan/status/wallet for known paid accounts, four PDF exports, webhook journal for signature errors, paid Stripe events without ledger rows, duplicate credits, job error rate, backup age.
5. Halt on: wrong SHA, authentication lockout, financial event rejection, missing paid entitlement, repeated credit.

### Monitoring
- `/api/version` SHA matches the approved candidate; `/api/healthz` OK; journald for `Stripe webhook retryable failure`, `failed authoritative validation`, `verified event not applied`, `Activation: ... failed`.
- Ledger reconciliation: `GET /api/stripe/reconciliation`; DB check of `purchased_credit` duplicates by `stripe_session_id` and `monthly_reset` duplicates per period.
- Backups: `scripts/check-backups.sh`; confirm newest dump age and checksum.

### Rollback
- Stop rollout; keep webhook backlog intact; restore previous paired API/web artifacts by SHA; restart; verify `/api/version`, health, login and persisted plans.
- Do not edit Stripe records or delete ledger rows to "fix" state; replay only idempotent webhook events after confirming the validator matches.
- Database restore needs a separately approved incident plan (pause writers, restore snapshot, reconcile Stripe-to-ledger for all events after the snapshot). DEV restore rehearsal is verified from `dev-full-20261223-230951.dump` (pg_restore --list = 110 table sections, sha256 recorded beside the dump).
