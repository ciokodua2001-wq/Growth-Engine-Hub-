-- Database-backed mutex serialising subscription checkout / plan-change per user.
CREATE TABLE IF NOT EXISTS "subscription_checkout_locks" (
  "user_id" text PRIMARY KEY NOT NULL,
  "token" text NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
