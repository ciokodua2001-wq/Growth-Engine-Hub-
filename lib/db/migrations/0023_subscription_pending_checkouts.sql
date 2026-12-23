-- Tracks the single in-flight subscription Checkout session per user so repeated
-- clicks / retries reuse the same session instead of creating duplicate ones.
CREATE TABLE IF NOT EXISTS "subscription_pending_checkouts" (
  "user_id" text PRIMARY KEY NOT NULL,
  "session_id" text NOT NULL,
  "price_id" text NOT NULL,
  "plan" text NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone NOT NULL DEFAULT now()
);
