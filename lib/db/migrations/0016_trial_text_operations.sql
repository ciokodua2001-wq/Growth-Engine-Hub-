CREATE TABLE IF NOT EXISTS "trial_text_operations" (
	"id" serial PRIMARY KEY NOT NULL,
	"operation_key" text NOT NULL,
	"user_id" text NOT NULL,
	"reserved_usd" double precision NOT NULL DEFAULT 0,
	"actual_usd" double precision NOT NULL DEFAULT 0,
	"status" text NOT NULL DEFAULT 'reserved',
	"created_at" timestamptz NOT NULL DEFAULT now(),
	"updated_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "trial_text_operations_key_idx" ON "trial_text_operations" ("operation_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "trial_text_operations_user_idx" ON "trial_text_operations" ("user_id");
