# GrowthForge - Production Migration Safety Review

HEAD `9e92551`. Scope: `0006_stormy_hawkeye.sql` + the `0007` backfill.

## 0006 review - additive and safe (no data loss)
`0006` is **additive only**: creates `admin_notifications`, `concierge_requests`, `support_email_log`, `support_ticket_messages`, `calendar_activities`, `storage_alerts`, `storage_usage`, and adds nullable/back-filled columns (`plan_usage.user_id`, `users.subscription_*`, `video_wallets.billing_period_start`, `support_tickets.*`, `projects.branding_*`, `commercial_assemblies.claimed_*`). The only "destructive-looking" line is `ALTER TABLE plan_usage ALTER COLUMN project_id DROP NOT NULL` - this is a relaxation (allows user-scoped rows), not a data delete. **No existing data is dropped.**

## Risk found - historical plan_usage consumption
Before `0006`, `plan_usage` was project-scoped (`project_id` set, no `user_id`). The quota engine (`lib/planLimits.ts`) now keys `consumeQuota`/`getQuotaRemaining` on `(user_id, feature, period_start)`. Historical rows therefore:
1. Have `user_id = NULL` → invisible under the new query → **allowance reset** (customer could re-consume).
2. Multiple projects under one owner → potential duplicate `(user_id, feature, period_start)` → unique-index collision if naively backfilled.
3. `period_start` was the calendar-month start, but the new key is `subscription_period_start` → even with `user_id`, the period key mismatches.

## Backfill - `lib/db/migrations/0007_plan_usage_backfill.sql`
Idempotent, additive, transaction-wrapped:
1. Backfill `user_id` from `projects.owner_id` (NULL rows only).
2. Aggregate duplicate `(user_id, feature, period_start)` rows: sum `count` into the lowest-id row, delete the rest (prevents double counting + index violation).
3. Reconcile `period_start` to `subscription_period_start` for current-calendar-month rows (idempotent; historical months untouched).

## Required validation procedure (before any prod run)
1. `pg_dump` the production DB to an isolated copy (separate database on the same host or a scratch host).
2. Record before-counts: `SELECT count(*) FROM plan_usage WHERE user_id IS NULL;` and per-(user_id, feature, period_start) duplicates.
3. Apply `0007` to the **copy only**.
4. Verify after-counts: `user_id IS NULL` count == 0 for rows that had a project; zero remaining duplicate `(user_id, feature, period_start)` groups; `SUM(count)` preserved vs before.
5. Spot-check 3 known paid users: their remaining quota matches their real historical consumption (no reset, no inflation).
6. Confirm rollback path: restore the copy, re-run `drizzle-kit generate` against reverted schema, or restore from Wasabi/daily backup.

## Not executed here
Per the execution restrictions, **no destructive production migration command was run**. The backfill is version-controlled + reviewed but must be validated on a copy before any production apply.
