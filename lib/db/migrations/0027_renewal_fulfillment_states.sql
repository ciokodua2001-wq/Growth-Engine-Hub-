-- 0027: renewal fulfillment state machine.
-- A claimed marker is NOT a fulfilled renewal: entitlement writes and the
-- marker transition to 'fulfilled' happen inside one transaction, and any
-- failure leaves a recoverable 'recovery_required' row for the worker.
ALTER TABLE subscription_renewal_fulfillments
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_error text,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS subscription_renewal_fulfillments_recovery_idx
  ON subscription_renewal_fulfillments (status, updated_at);
