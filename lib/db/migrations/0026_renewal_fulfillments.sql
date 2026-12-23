-- 0026: durable renewal-fulfillment marker.
--
-- A subscription timestamp (invoice.paid arriving before or after
-- customer.subscription.updated) must never establish that monthly capacity was
-- granted. This table is the independent, unique record of which renewal period
-- was financially fulfilled, so both webhook orderings and duplicate deliveries
-- converge on exactly one replenishment.
CREATE TABLE IF NOT EXISTS subscription_renewal_fulfillments (
  id serial PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  stripe_subscription_id text NOT NULL,
  stripe_invoice_id text NOT NULL,
  billing_reason text,
  period_start timestamptz NOT NULL,
  period_end timestamptz,
  plan text NOT NULL,
  amount_paid integer,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS subscription_renewal_fulfillments_unique
  ON subscription_renewal_fulfillments (stripe_subscription_id, period_start);
CREATE INDEX IF NOT EXISTS subscription_renewal_fulfillments_user_idx
  ON subscription_renewal_fulfillments (user_id);
