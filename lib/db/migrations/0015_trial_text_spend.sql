CREATE TABLE IF NOT EXISTS "trial_text_spend" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"trial_started_at" timestamptz NOT NULL DEFAULT now(),
	"reserved_usd" double precision NOT NULL DEFAULT 0,
	"spent_usd" double precision NOT NULL DEFAULT 0,
	"reservation_count" integer NOT NULL DEFAULT 0,
	"updated_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "trial_text_spend_user_idx" ON "trial_text_spend" ("user_id");
