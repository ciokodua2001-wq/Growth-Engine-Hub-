# Draft PR: customer content integrity and renewal accounting

Base: `main`. Head: `dev/customer-content-integrity`.

Preserves tenant-grounded ads, retry idempotency, audit-preserving DEV quarantine, whitepaper validation, factual case-study instructions, and project identity in campaign PDFs. Adds signed HTTP renewal coverage against the real accounting service and an isolated PostgreSQL database; Stripe transport is stubbed. Keep the existing lightweight webhook test as well.

## Merge and launch gates

- Open as a draft. Do not enable auto-merge or push directly to `main`. Repository administrators must check GitHub webhooks, installed apps, Actions/environments, required checks, and external platform branch watchers before marking ready. The absence of checked-in workflows is not evidence that a merge is safe.
- Require the API suite (including `customerContentHttp`, `campaignReservation`, `brandedPdf.integration`, `webhookHttpRetry` and `webhookRenewalAccounting.integration`) and both typechecks/builds for any change to these paths. Treat skipped live acceptance separately from passing regression tests.
- Record Sandbox evidence for signup and subscription, authentication-required payment, declined payment, upgrade, downgrade, cancellation, and automatic renewal. Record invoice/event references and before/after entitlements; do not use live mode or real funds.
- Test ordinary DEV sign-ins on Trial, Starter, Get-Going, Growth, and Agency with authorized disposable accounts; record persisted permissions, restrictions, tenant separation, and permitted generation without billable calls. Identify the King Koll project by its authorized environment and project ID before accessing it. Verify Agency restrictions and protected owner invariants.
- Verify white-label logo upload, persistence after signing in again, separate client projects and fallback branding. Render and inspect every page of four PDF types, checking content, overlap, blank pages, branding, and pagination.
- Provision the DEV Turnstile public site key and matching secret out of band. Build with the public key, verify allowed hosts and actions for sign-up, sign-in and password reset, then enable server enforcement. Check success and rejection paths before proposing the production equivalent.
- Preserve sanitized acceptance evidence before deleting any test data. Delete only explicitly approved disposable account IDs after checking test-account status, non-owner status and no purchased balances or active billing. Verify reuse with an authorized test email and leave protected data untouched.

## Production operator checklist (instructions only)

Use [the deployment runbook](../PRODUCTION_RELEASE_RUNBOOK.md) and [backup/recovery/alerting procedures](../PRODUCTION_BACKUP_RECOVERY_AND_ALERTING.md). Before authorization, record previous and candidate SHAs, verify encrypted backup freshness and integrity, and rehearse restore into an isolated database with no app attached. Pin both API and frontend artifacts for the prior release. After an authorized deploy, independently verify `/api/version`, `/api/healthz`, auth and entitlement reads, and alerting for webhook 5xx, failed/recoverable renewals, database availability and backup age. Roll back application artifacts to the recorded SHA if release checks fail; verify health and version again. Do not overwrite a production database or drop data during application rollback. Any data restore requires separate approval and reconciliation of transactions since the backup.
