CREATE TABLE IF NOT EXISTS "social_image_operations" (
  "id" serial PRIMARY KEY NOT NULL,
  "operation_key" text NOT NULL,
  "user_id" text NOT NULL,
  "project_id" integer,
  "content_hash" text NOT NULL,
  "status" text DEFAULT 'reserved' NOT NULL,
  "result_url" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "social_image_operations_key_idx" ON "social_image_operations" USING btree ("operation_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "social_image_operations_user_idx" ON "social_image_operations" USING btree ("user_id");
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "social_image_operations" ADD CONSTRAINT "social_image_operations_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
