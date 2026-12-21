ALTER TABLE "google_calendar_connections" ADD COLUMN "pending_state" text;--> statement-breakpoint
ALTER TABLE "google_calendar_connections" ADD COLUMN "pending_state_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "google_calendar_connections" ADD COLUMN "pending_state_actor_id" text;