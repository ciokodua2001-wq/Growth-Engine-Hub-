ALTER TABLE "video_second_logs" ADD COLUMN IF NOT EXISTS "operation_key" text;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "video_second_logs_operation_key" ON "video_second_logs" ("operation_key");
