ALTER TABLE "social_image_operations" ADD COLUMN IF NOT EXISTS "credit_recorded_at" timestamp with time zone;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "platform_credit_transactions_reference_id_idx" ON "platform_credit_transactions" ("reference_id") WHERE "reference_id" LIKE 'social-image:%';
