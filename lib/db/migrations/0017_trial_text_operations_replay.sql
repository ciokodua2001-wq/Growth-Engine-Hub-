ALTER TABLE "trial_text_operations" ADD COLUMN IF NOT EXISTS "project_id" integer;
--> statement-breakpoint
ALTER TABLE "trial_text_operations" ADD COLUMN IF NOT EXISTS "content_hash" text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE "trial_text_operations" ADD COLUMN IF NOT EXISTS "result_json" jsonb;
