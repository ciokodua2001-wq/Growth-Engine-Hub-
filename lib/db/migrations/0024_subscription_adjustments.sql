-- Durable ledger of mid-cycle subscription adjustments + effective in-period
-- prorated allowances (per account + billing period).
CREATE TABLE IF NOT EXISTS "subscription_adjustments" (
  "id" serial PRIMARY KEY NOT NULL,
  "operation_id" text NOT NULL,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "stripe_customer_id" text,
  "stripe_subscription_id" text NOT NULL,
  "stripe_subscription_item_id" text,
  "from_plan" text NOT NULL,
  "to_plan" text NOT NULL,
  "from_price_id" text,
  "to_price_id" text NOT NULL,
  "billing_period_start" timestamp with time zone,
  "billing_period_end" timestamp with time zone,
  "effective_at" timestamp with time zone NOT NULL,
  "proration_timestamp" bigint,
  "remaining_fraction" numeric(12, 9),
  "previous_allowances" jsonb,
  "additional_allowances" jsonb,
  "adjusted_allowances" jsonb,
  "consumed_at_upgrade" jsonb,
  "purchased_at_upgrade" jsonb,
  "stripe_invoice_id" text,
  "stripe_payment_intent_id" text,
  "amount_previewed" integer,
  "amount_charged" integer,
  "currency" text,
  "status" text NOT NULL DEFAULT 'pending',
  "reconciliation_status" text NOT NULL DEFAULT 'pending',
  "failure_reason" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS "subscription_adjustments_operation_id_key" ON "subscription_adjustments" ("operation_id");
CREATE INDEX IF NOT EXISTS "subscription_adjustments_user_idx" ON "subscription_adjustments" ("user_id");
CREATE INDEX IF NOT EXISTS "subscription_adjustments_sub_idx" ON "subscription_adjustments" ("stripe_subscription_id");

CREATE TABLE IF NOT EXISTS "subscription_period_entitlements" (
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "period_start" timestamp with time zone NOT NULL,
  "period_end" timestamp with time zone,
  "plan" text NOT NULL,
  "allowances" jsonb NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS "subscription_period_entitlements_pk" ON "subscription_period_entitlements" ("user_id", "period_start");
