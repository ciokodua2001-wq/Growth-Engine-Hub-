# DEV account inventory — protected (candidate 68c2602)

**UPDATE 2026-12-24 — privacy cleanup executed.** The 6 disposable trial fixtures below (`dev-e2e-1792228308`, `dev-e2e-b-1792228507`, `dev-test-site`, `gftest-socialonly`, `omni-e2e-1794510655`, `test-dev-1792302543636`) were deleted in one transaction after preconditions passed (non-owner, plan/status trial, no Stripe customer/subscription, no purchased credit rows, no purchased wallet balance, no team members) and after a fresh encrypted DEV backup (`s3://strapli-tech-main/_infra-backups/growthforge-dev/2026/12/growthforge_dev-2026-12-24T00-18-10Z.dump.gpg`). Removed: 6 users, 6 auth accounts, 7 sessions, 9 projects (cascade), 1 plan_usage row. **DEV now has 18 accounts**; owner, owner-adjacent gmail, billing-associated and credit-bearing fixtures are untouched. The table below is retained as the pre-cleanup snapshot (rows 14–19, 21–22 marked deleted).

> **Privacy remediation 2026-12-24:** every identifiable customer/owner address was removed from this document and the other tracked docs (personal addresses → `owner-alias-* [redacted]`; fixture addresses → `…@fixture.invalid`). Account ids, Stripe customer/subscription ids and classes are retained as anonymized operational evidence. Public service mailboxes (`onboarding@`, `notifications@`, `noreply@`) are unchanged.

## Classification rules
- **Owner — protected:** `is_owner = true`. Preserve account, Agency entitlement, projects, integrations, branding, purchased credits and financial records.
- **Owner-adjacent (gmail):** personal-looking gmail accounts (including owner aliases). Preserve; cleanup requires explicit owner confirmation.
- **Credit-bearing acceptance fixture:** carries purchased video credits and/or the genuine Sandbox $249 Growth subscription used as launch evidence. Preserve.
- **Billing-associated fixture:** has a Stripe customer and/or Sandbox subscription from acceptance runs. Preserve until the Sandbox subscription/customer is cancelled and the ledger is archived; removal needs owner authorisation.
- **Disposable trial fixture:** `trial`, no Stripe customer/subscription, no purchases. Proposed deletion after owner approval; each still owns projects, so a project/asset export must precede deletion.

| # | Account email | Account id | Plan / status | Stripe customer | Stripe subscription | Projects | Purchased credits | Class | Proposed disposition |
|---|---|---|---|---|---|---|---|---|---|
| 1 | owner-account [redacted] | `FAxMVFHdJ9QFkW2MTXWezeheWoza1KiY` | agency / active | cus_Vr60N0KIyVT84o | - | 6 | 1 | Owner — protected | Preserve everything (Agency, 6 projects, branding, wallet, financial records) |
| 2 | owner-alias-A [redacted] | `wsPho6NL8plgQcPjp5qqnKzebI9hJMmd` | get-going / active | - | - | 3 | 0 | Owner-adjacent (gmail) | Preserve — owner confirmation required before any cleanup |
| 3 | owner-alias-B [redacted] | `pt3sZy3aWGkKVgWoZFkZiYaNEIGxcCEj` | growth / active | cus_VTO7um1sQtMObM | sub_1USRSqGfF1AjsQ4BxoMTz3iF | 6 | 0 | Owner-adjacent (gmail) | Preserve — owner confirmation required before any cleanup |
| 4 | journey+04d44a2e@fixture.invalid | `acc_04d44a2e` | growth / active | cus_VrUowDg5Ziik2q | sub_1UplolGfF1AjsQ4BzkXEUwIU | 1 | 1 | Credit-bearing acceptance fixture | Preserve — launch/billing evidence |
| 5 | journey+695acafa@fixture.invalid | `acc_695acafa` | growth / active | cus_VrUozBGOBGQ6UQ | sub_1UplpBGfF1AjsQ4Ba7vim6Ku | 1 | 1 | Credit-bearing acceptance fixture | Preserve — launch/billing evidence |
| 6 | gf-rc-get-going-f2a4f93281@fixture.invalid | `5syJ8JuFoJuz86N6u3H1sgnF99mjT5Sp` | growth / active | cus_VrgiJB0BGBWJln | sub_1UpxLuGfF1AjsQ4BuVRwgXl4 | 1 | 0 | Billing-associated fixture | Preserve for audit; archive ledger + cancel Sandbox subscription/customer before removal (owner authorisation) |
| 7 | gf-rc-growth-4be02c1291@fixture.invalid | `PawUZ3juNDQwFKeHlsYVCx3Su4uWJJnb` | growth / active | cus_VrgidFVMMXV96O | sub_1UpxLxGfF1AjsQ4BYpYw1rrm | 1 | 0 | Billing-associated fixture | Preserve for audit; archive ledger + cancel Sandbox subscription/customer before removal (owner authorisation) |
| 8 | gf-rc-hosted-growth-933fafcdef@fixture.invalid | `o6f7rOdUewNvup27zSjuzq2tt01lAwrL` | growth / active | cus_VrgqNUgQSzj6Ei | sub_1UpyBuGfF1AjsQ4B2XvAWGMb | 1 | 0 | Credit-bearing acceptance fixture | Preserve — launch/billing evidence |
| 9 | stripe-accept-starter@fixture.invalid | `__stripe_accept_starter__` | starter / active | cus_Vr31jDe2lsg3fT | - | 0 | 1 | Credit-bearing acceptance fixture | Preserve — launch/billing evidence |
| 10 | stripe-checkout-accept-1797924919@fixture.invalid | `TEKbVnaZuO6CbfCABKDPE1JNDvDUUVbA` | starter / active | cus_Vr5nIEDuuX09Bx | - | 0 | 0 | Billing-associated fixture | Preserve for audit; archive ledger + cancel Sandbox subscription/customer before removal (owner authorisation) |
| 11 | owner-alias-C [redacted] | `hjT4ZDC6YP7YlLYnnWufLWVPwRnVGDmn` | starter / active | cus_Vr7GCN3sxNbDVL | sub_1UpPgGGfF1AjsQ4B5Y2A58Hr | 1 | 0 | Owner-adjacent (gmail) | Preserve — owner confirmation required before any cleanup |
| 12 | journey+bfe97941@fixture.invalid | `acc_bfe97941` | starter / active | cus_VrUoaJyEXDRoTi | sub_1UploYGfF1AjsQ4BSoloZVmv | 1 | 0 | Billing-associated fixture | Preserve for audit; archive ledger + cancel Sandbox subscription/customer before removal (owner authorisation) |
| 13 | gf-rc-starter-11907205d2@fixture.invalid | `UONhhwNg5jaRa2OaXCCSkNx6l85duIJ0` | starter / active | cus_Vrgid0cAdKQzGP | sub_1UpxLRGfF1AjsQ4B1m7GybGc | 1 | 2 | Credit-bearing acceptance fixture | Preserve — launch/billing evidence |
| 14 | dev-e2e-1792228308@fixture.invalid | `zX4FptIZv3t6VtAsGOBNwLFTzmMrR4pw` | trial / trial | - | - | 1 | 0 | Disposable trial fixture — **DELETED 2026-12-24** | Removed with its projects in the privacy cleanup |
| 15 | dev-e2e-b-1792228507@fixture.invalid | `PyKXoedH3fCvE31XfW8jOmCKPCEx5DgH` | trial / trial | - | - | 3 | 0 | Disposable trial fixture — **DELETED 2026-12-24** | Removed with its projects in the privacy cleanup |
| 16 | gftest-socialonly@fixture.invalid | `HN0XN4AbbfRXwzyz9r9yRNkjgUM0UuDt` | trial / trial | - | - | 2 | 0 | Disposable trial fixture — **DELETED 2026-12-24** | Removed with its projects in the privacy cleanup |
| 17 | test-dev-1792302543636@fixture.invalid | `U79CcRay83RGAaCuerj4OJEobJsIxKWp` | trial / trial | - | - | 1 | 0 | Disposable trial fixture — **DELETED 2026-12-24** | Removed with its projects in the privacy cleanup |
| 18 | dev-test-site@fixture.invalid | `eZO8T2gw9M6ZH1fp6B8cncyxCUEb1jWS` | trial / trial | - | - | 1 | 0 | Disposable trial fixture — **DELETED 2026-12-24** | Removed with its projects in the privacy cleanup |
| 19 | global-audit-1793360256@fixture.invalid | `ZWgWeDxw9QNrr4Yu2EWtptARItY4kd5z` | trial / trial | cus_VXIlwf0LOK4a28 | - | 1 | 0 | Billing-associated fixture | Preserve for audit; archive ledger + cancel Sandbox subscription/customer before removal (owner authorisation) |
| 20 | omni-e2e-1794510655@fixture.invalid | `vqfe2ujxBk8OhSo6I3wN3kh6LN130mCk` | trial / trial | - | - | 1 | 0 | Disposable trial fixture — **DELETED 2026-12-24** | Removed with its projects in the privacy cleanup |
| 21 | stripe-accept-growth-1797927977@fixture.invalid | `stripe_accept_growth_1797927977` | trial / trial | cus_Vr6bZbbxOOogWL | - | 0 | 0 | Billing-associated fixture | Preserve for audit; archive ledger + cancel Sandbox subscription/customer before removal (owner authorisation) |
| 22 | stripe-accept-get-going-1797927977@fixture.invalid | `stripe_accept_getgoing_1797927977` | trial / trial | cus_Vr6bhzCt0BJ9wZ | - | 0 | 0 | Billing-associated fixture | Preserve for audit; archive ledger + cancel Sandbox subscription/customer before removal (owner authorisation) |
| 23 | stripe-accept-starter-1797927977@fixture.invalid | `stripe_accept_starter_1797927977` | trial / trial | cus_Vr6bJwaF7UUMa8 | - | 0 | 0 | Billing-associated fixture | Preserve for audit; archive ledger + cancel Sandbox subscription/customer before removal (owner authorisation) |
| 24 | owner-alias-E [redacted] | `WC7sME4ZmSgnTFoxfmuOygTIlzA2g93e` | trial / trial | - | - | 0 | 0 | Owner-adjacent (gmail) | Preserve — owner confirmation required before any cleanup |

## Totals

- Billing-associated fixture: 8
- Disposable trial fixture: 6
- Credit-bearing acceptance fixture: 5
- Owner — protected: 1
- Owner-adjacent (gmail): 4

Sum: 24 accounts = Owner 1 + Owner-adjacent (gmail) 4 + Credit-bearing acceptance 5 (including the two genuine hosted-paying fixtures `UONhhwNg…` Starter with 2 purchases and `o6f7rOdU…` Growth with the active $249 subscription) + Billing-associated 8 + Disposable trial 6. No record was deleted in this turn.

Protected records to preserve regardless of disposition: owner Agency entitlement, 6 owner projects, owner branding and integrations, both paid fixtures' wallets and all 6 `purchased_credit` ledger rows, and every `stripe_session_id` / `stripe_subscription_id` reference listed above.

Backup taken before the earlier cleanup (verified, sha256 recorded): `/home/ubuntu/dev/backups/dev-full-20261223-230951.dump`.


## Post-incident state (2026-12-24, candidate `0dccb6c`)

- DEV has **19 accounts**: owner 1, owner-adjacent (gmail) 5, credit-bearing/billing fixtures 12, disposable trial fixtures 0 (the 6 disposable trial fixtures were removed in the earlier privacy cleanup; nothing else was deleted).
- New since the last inventory: one owner-adjacent trial account (`bNVHHIfd…`, address redacted → `owner-alias-F [redacted]`) that registered through the live Turnstile flow and owns **project 141** (`ng.quantivarian.com`). Its account, project and classification are preserved untouched; its project-141 trial-usage row and failed-analysis placeholder created by the blocked attempt were corrected (see `INCIDENT_2026-12-24_TRIAL_PROVIDER_CONFIG.md`).
- Billing fixtures used during the 2026-12-24 acceptance (`5syJ8JuF…` / `sub_1UpxLuGf…`) were driven through cancel → withdraw and DB boundary transitions, then restored to `active` with `cancel_at_period_end=false` and the original period end. No purchases, credits or wallet balances were altered.
- Email-reuse re-registration remains to be verified after the eventual fixture cleanup (owner-authorised).

## Historical exposure assessment

- No Git history was rewritten. The addresses appear in earlier commits (latest exposing commit: `11a6fba`), so anyone with repository read access can read them from history.
- Classification: repository is private; addresses are mostly @gmail (owner/owner-adjacent) and non-routable `@invalid.test` / `@example.com` fixtures. No credentials, keys or tokens were ever in those docs.
- Recommendation: keep the repository private; if it is ever made public, rewrite history (`git filter-repo`) before publishing, and treat the owner/owner-adjacent gmail addresses as disclosed for phishing purposes.
