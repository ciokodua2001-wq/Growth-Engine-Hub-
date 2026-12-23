-- 0025: authoritative quotations + durable, recoverable upgrade reconciliation.
--
-- Adds the server-generated quotation store (5-minute validity) and the recovery
-- state needed to apply a PAID adjustment exactly once without ever charging
-- again.

ALTER TABLE subscription_adjustments
  ADD COLUMN IF NOT EXISTS quotation_id text,
  ADD COLUMN IF NOT EXISTS intent jsonb,
  ADD COLUMN IF NOT EXISTS hosted_invoice_url text,
  ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_attempt_at timestamptz,
  ADD COLUMN IF NOT EXISTS next_attempt_at timestamptz,
  ADD COLUMN IF NOT EXISTS payment_confirmed_at timestamptz,
  ADD COLUMN IF NOT EXISTS entitlement_applied_at timestamptz;

CREATE INDEX IF NOT EXISTS subscription_adjustments_status_idx
  ON subscription_adjustments (status, next_attempt_at);
CREATE INDEX IF NOT EXISTS subscription_adjustments_invoice_idx
  ON subscription_adjustments (stripe_invoice_id);

CREATE TABLE IF NOT EXISTS subscription_quotations (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  stripe_customer_id text NOT NULL,
  stripe_subscription_id text NOT NULL,
  stripe_subscription_item_id text NOT NULL,
  from_plan text NOT NULL,
  to_plan text NOT NULL,
  from_price_id text NOT NULL,
  to_price_id text NOT NULL,
  direction text NOT NULL,
  period_start timestamptz,
  period_end timestamptz,
  proration_timestamp bigint NOT NULL,
  preview jsonb NOT NULL,
  amount_due_cents integer NOT NULL,
  currency text NOT NULL,
  usage_snapshot jsonb,
  allowance_calc jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  consumed_by_operation_id text,
  superseded_by text
);

CREATE INDEX IF NOT EXISTS subscription_quotations_user_idx
  ON subscription_quotations (user_id);
CREATE INDEX IF NOT EXISTS subscription_quotations_expiry_idx
  ON subscription_quotations (expires_at);
