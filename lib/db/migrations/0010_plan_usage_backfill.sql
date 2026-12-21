-- 0007 - plan_usage subscription-holder backfill (idempotent, additive)
-- ---------------------------------------------------------------------------
-- Migration 0006 added plan_usage.user_id and the unique index
-- (user_id, feature, period_start), but historical rows were project-scoped
-- (project_id set, user_id NULL). Under the new user-keyed accounting those
-- rows become invisible -> allowance reset. This backfill recovers them.
--
-- Run in a single transaction against an isolated production-like COPY first;
-- verify row counts before/after. Do NOT run on a live production DB without
-- the copy-validation step in docs/MIGRATION_SAFETY_REVIEW.md.

BEGIN;

-- 1) Backfill user_id from project ownership (only NULL rows; idempotent).
UPDATE plan_usage pu
SET user_id = p.owner_id
FROM projects p
WHERE pu.user_id IS NULL
  AND pu.project_id IS NOT NULL
  AND p.id = pu.project_id;

-- 2) Aggregate duplicate (user_id, feature, period_start) rows that now collide
--    from multiple projects: sum count into the lowest-id row, delete the rest.
DELETE FROM plan_usage pu
USING plan_usage keep
WHERE keep.user_id = pu.user_id
  AND keep.feature = pu.feature
  AND keep.period_start = pu.period_start
  AND keep.id < pu.id;

--    (count already summed below; the kept row holds the total)
UPDATE plan_usage pu
SET count = agg.total
FROM (
  SELECT MIN(id) AS id, SUM(count) AS total
  FROM plan_usage
  GROUP BY user_id, feature, period_start
  HAVING COUNT(*) > 1
) agg
WHERE pu.id = agg.id;

-- 3) Reconcile period_start for rows still inside the current calendar month to
--    the user's subscription period, so existing consumption counts under the
--    new period key. Historical rows outside the current month are untouched.
UPDATE plan_usage pu
SET period_start = u.subscription_period_start
FROM users u
WHERE pu.user_id = u.id
  AND u.subscription_period_start IS NOT NULL
  AND pu.period_start >= date_trunc('month', now())
  AND pu.period_start <> u.subscription_period_start;

COMMIT;
