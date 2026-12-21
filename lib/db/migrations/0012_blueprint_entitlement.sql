ALTER TABLE "video_wallets" ADD COLUMN IF NOT EXISTS "purchased_blueprints" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "video_wallets" ADD COLUMN IF NOT EXISTS "total_purchased_blueprints" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "video_second_logs" ADD COLUMN IF NOT EXISTS "blueprint_changed" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "video_second_logs" ADD COLUMN IF NOT EXISTS "new_blueprint_balance" integer DEFAULT 0 NOT NULL;
