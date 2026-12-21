ALTER TABLE "campaign_reservations" ADD COLUMN IF NOT EXISTS "content_hash" text;
--> statement-breakpoint
ALTER TABLE "campaign_reservations" ADD COLUMN IF NOT EXISTS "result_json" jsonb;
