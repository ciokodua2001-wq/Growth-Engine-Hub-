# DEV account inventory — protected (candidate 68c2602)

**UPDATE 2026-12-24 — privacy cleanup executed.** The 6 disposable trial fixtures below (`dev-e2e-1792228308`, `dev-e2e-b-1792228507`, `dev-test-site`, `gftest-socialonly`, `omni-e2e-1794510655`, `test-dev-1792302543636`) were deleted in one transaction after preconditions passed (non-owner, plan/status trial, no Stripe customer/subscription, no purchased credit rows, no purchased wallet balance, no team members) and after a fresh encrypted DEV backup (`s3://strapli-tech-main/_infra-backups/growthforge-dev/2026/12/growthforge_dev-2026-12-24T00-18-10Z.dump.gpg`). Removed: 6 users, 6 auth accounts, 7 sessions, 9 projects (cascade), 1 plan_usage row. **DEV now has 18 accounts**; owner, owner-adjacent gmail, billing-associated and credit-bearing fixtures are untouched. The table below is retained as the pre-cleanup snapshot (rows 14–19, 21–22 marked deleted).

## Classification rules
- **Owner — protected:** `is_owner = true`. Preserve account, Agency entitlement, projects, integrations, branding, purchased credits and financial records.
- **Owner-adjacent (gmail):** personal-looking gmail accounts (including owner aliases). Preserve; cleanup requires explicit owner confirmation.
- **Credit-bearing acceptance fixture:** carries purchased video credits and/or the genuine Sandbox $249 Growth subscription used as launch evidence. Preserve.
- **Billing-associated fixture:** has a Stripe customer and/or Sandbox subscription from acceptance runs. Preserve until the Sandbox subscription/customer is cancelled and the ledger is archived; removal needs owner authorisation.
- **Disposable trial fixture:** `trial`, no Stripe customer/subscription, no purchases. Proposed deletion after owner approval; each still owns projects, so a project/asset export must precede deletion.

| # | Account email | Account id | Plan / status | Stripe customer | Stripe subscription | Projects | Purchased credits | Class | Proposed disposition |
|---|---|---|---|---|---|---|---|---|---|
| 1 | theoctavid@gmail.com | `FAxMVFHdJ9QFkW2MTXWezeheWoza1KiY` | agency / active | cus_Vr60N0KIyVT84o | - | 6 | 1 | Owner — protected | Preserve everything (Agency, 6 projects, branding, wallet, financial records) |
| 2 | daumanny@gmail.com | `wsPho6NL8plgQcPjp5qqnKzebI9hJMmd` | get-going / active | - | - | 3 | 0 | Owner-adjacent (gmail) | Preserve — owner confirmation required before any cleanup |
| 3 | charlieokos2001@gmail.com | `pt3sZy3aWGkKVgWoZFkZiYaNEIGxcCEj` | growth / active | cus_VTO7um1sQtMObM | sub_1USRSqGfF1AjsQ4BxoMTz3iF | 6 | 0 | Owner-adjacent (gmail) | Preserve — owner confirmation required before any cleanup |
| 4 | journey+04d44a2e@invalid.test | `acc_04d44a2e` | growth / active | cus_VrUowDg5Ziik2q | sub_1UplolGfF1AjsQ4BzkXEUwIU | 1 | 1 | Credit-bearing acceptance fixture | Preserve — launch/billing evidence |
| 5 | journey+695acafa@invalid.test | `acc_695acafa` | growth / active | cus_VrUozBGOBGQ6UQ | sub_1UplpBGfF1AjsQ4Ba7vim6Ku | 1 | 1 | Credit-bearing acceptance fixture | Preserve — launch/billing evidence |
| 6 | gf-rc-get-going-f2a4f93281@example.com | `5syJ8JuFoJuz86N6u3H1sgnF99mjT5Sp` | growth / active | cus_VrgiJB0BGBWJln | sub_1UpxLuGfF1AjsQ4BuVRwgXl4 | 1 | 0 | Billing-associated fixture | Preserve for audit; archive ledger + cancel Sandbox subscription/customer before removal (owner authorisation) |
| 7 | gf-rc-growth-4be02c1291@example.com | `PawUZ3juNDQwFKeHlsYVCx3Su4uWJJnb` | growth / active | cus_VrgidFVMMXV96O | sub_1UpxLxGfF1AjsQ4BYpYw1rrm | 1 | 0 | Billing-associated fixture | Preserve for audit; archive ledger + cancel Sandbox subscription/customer before removal (owner authorisation) |
| 8 | gf-rc-hosted-growth-933fafcdef@example.com | `o6f7rOdUewNvup27zSjuzq2tt01lAwrL` | growth / active | cus_VrgqNUgQSzj6Ei | sub_1UpyBuGfF1AjsQ4B2XvAWGMb | 1 | 0 | Credit-bearing acceptance fixture | Preserve — launch/billing evidence |
| 9 | stripe-accept-starter@invalid.test | `__stripe_accept_starter__` | starter / active | cus_Vr31jDe2lsg3fT | - | 0 | 1 | Credit-bearing acceptance fixture | Preserve — launch/billing evidence |
| 10 | stripe-checkout-accept-1797924919@invalid.test | `TEKbVnaZuO6CbfCABKDPE1JNDvDUUVbA` | starter / active | cus_Vr5nIEDuuX09Bx | - | 0 | 0 | Billing-associated fixture | Preserve for audit; archive ledger + cancel Sandbox subscription/customer before removal (owner authorisation) |
| 11 | charl_7890edakjh@gmail.com | `hjT4ZDC6YP7YlLYnnWufLWVPwRnVGDmn` | starter / active | cus_Vr7GCN3sxNbDVL | sub_1UpPgGGfF1AjsQ4B5Y2A58Hr | 1 | 0 | Owner-adjacent (gmail) | Preserve — owner confirmation required before any cleanup |
| 12 | journey+bfe97941@invalid.test | `acc_bfe97941` | starter / active | cus_VrUoaJyEXDRoTi | sub_1UploYGfF1AjsQ4BSoloZVmv | 1 | 0 | Billing-associated fixture | Preserve for audit; archive ledger + cancel Sandbox subscription/customer before removal (owner authorisation) |
| 13 | gf-rc-starter-11907205d2@example.com | `UONhhwNg5jaRa2OaXCCSkNx6l85duIJ0` | starter / active | cus_Vrgid0cAdKQzGP | sub_1UpxLRGfF1AjsQ4B1m7GybGc | 1 | 2 | Credit-bearing acceptance fixture | Preserve — launch/billing evidence |
| 14 | dev-e2e-1792228308@example.com | `zX4FptIZv3t6VtAsGOBNwLFTzmMrR4pw` | trial / trial | - | - | 1 | 0 | Disposable trial fixture — **DELETED 2026-12-24** | Removed with its projects in the privacy cleanup |
| 15 | dev-e2e-b-1792228507@example.com | `PyKXoedH3fCvE31XfW8jOmCKPCEx5DgH` | trial / trial | - | - | 3 | 0 | Disposable trial fixture — **DELETED 2026-12-24** | Removed with its projects in the privacy cleanup |
| 16 | gftest-socialonly@example.com | `HN0XN4AbbfRXwzyz9r9yRNkjgUM0UuDt` | trial / trial | - | - | 2 | 0 | Disposable trial fixture — **DELETED 2026-12-24** | Removed with its projects in the privacy cleanup |
| 17 | test-dev-1792302543636@example.com | `U79CcRay83RGAaCuerj4OJEobJsIxKWp` | trial / trial | - | - | 1 | 0 | Disposable trial fixture — **DELETED 2026-12-24** | Removed with its projects in the privacy cleanup |
| 18 | dev-test-site@example.com | `eZO8T2gw9M6ZH1fp6B8cncyxCUEb1jWS` | trial / trial | - | - | 1 | 0 | Disposable trial fixture — **DELETED 2026-12-24** | Removed with its projects in the privacy cleanup |
| 19 | global-audit-1793360256@example.com | `ZWgWeDxw9QNrr4Yu2EWtptARItY4kd5z` | trial / trial | cus_VXIlwf0LOK4a28 | - | 1 | 0 | Billing-associated fixture | Preserve for audit; archive ledger + cancel Sandbox subscription/customer before removal (owner authorisation) |
| 20 | omni-e2e-1794510655@example.com | `vqfe2ujxBk8OhSo6I3wN3kh6LN130mCk` | trial / trial | - | - | 1 | 0 | Disposable trial fixture — **DELETED 2026-12-24** | Removed with its projects in the privacy cleanup |
| 21 | stripe-accept-growth-1797927977@invalid.test | `stripe_accept_growth_1797927977` | trial / trial | cus_Vr6bZbbxOOogWL | - | 0 | 0 | Billing-associated fixture | Preserve for audit; archive ledger + cancel Sandbox subscription/customer before removal (owner authorisation) |
| 22 | stripe-accept-get-going-1797927977@invalid.test | `stripe_accept_getgoing_1797927977` | trial / trial | cus_Vr6bhzCt0BJ9wZ | - | 0 | 0 | Billing-associated fixture | Preserve for audit; archive ledger + cancel Sandbox subscription/customer before removal (owner authorisation) |
| 23 | stripe-accept-starter-1797927977@invalid.test | `stripe_accept_starter_1797927977` | trial / trial | cus_Vr6bJwaF7UUMa8 | - | 0 | 0 | Billing-associated fixture | Preserve for audit; archive ledger + cancel Sandbox subscription/customer before removal (owner authorisation) |
| 24 | ciokodua2001+gftest@gmail.com | `WC7sME4ZmSgnTFoxfmuOygTIlzA2g93e` | trial / trial | - | - | 0 | 0 | Owner-adjacent (gmail) | Preserve — owner confirmation required before any cleanup |

## Totals

- Billing-associated fixture: 8
- Disposable trial fixture: 6
- Credit-bearing acceptance fixture: 5
- Owner — protected: 1
- Owner-adjacent (gmail): 4

Sum: 24 accounts = Owner 1 + Owner-adjacent (gmail) 4 + Credit-bearing acceptance 5 (including the two genuine hosted-paying fixtures `UONhhwNg…` Starter with 2 purchases and `o6f7rOdU…` Growth with the active $249 subscription) + Billing-associated 8 + Disposable trial 6. No record was deleted in this turn.

Protected records to preserve regardless of disposition: owner Agency entitlement, 6 owner projects, owner branding and integrations, both paid fixtures' wallets and all 6 `purchased_credit` ledger rows, and every `stripe_session_id` / `stripe_subscription_id` reference listed above.

Backup taken before the earlier cleanup (verified, sha256 recorded): `/home/ubuntu/dev/backups/dev-full-20261223-230951.dump`.
