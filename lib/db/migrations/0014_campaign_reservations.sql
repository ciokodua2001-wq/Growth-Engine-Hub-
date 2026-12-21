CREATE TABLE IF NOT EXISTS "campaign_reservations" (
  "id" serial PRIMARY KEY,
  "operation_key" text NOT NULL,
  "user_id" text NOT NULL,
  "project_id" integer REFERENCES "projects"("id") ON DELETE cascade,
  "period_start" timestamp with time zone NOT NULL,
  "items" jsonb NOT NULL,
  "status" text NOT NULL DEFAULT 'reserved',
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  "finalized_at" timestamp with time zone,
  "released_at" timestamp with time zone
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "campaign_reservations_operation_key_idx" ON "campaign_reservations" ("operation_key");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "campaign_reservations_status_created_idx" ON "campaign_reservations" ("status", "created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "campaign_reservations_user_idx" ON "campaign_reservations" ("user_id");
