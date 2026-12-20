CREATE TABLE "onboarding_audit_log" (
	"id" serial PRIMARY KEY NOT NULL,
	"actor_id" text NOT NULL,
	"user_id" text NOT NULL,
	"action" text NOT NULL,
	"reason" text,
	"metadata" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "onboarding_availability" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"admin_timezone" text DEFAULT 'America/Edmonton' NOT NULL,
	"weekdays" text DEFAULT '2,3,4' NOT NULL,
	"start_time" text DEFAULT '10:00' NOT NULL,
	"end_time" text DEFAULT '14:00' NOT NULL,
	"buffer_minutes" integer DEFAULT 15 NOT NULL,
	"min_notice_hours" integer DEFAULT 24 NOT NULL,
	"max_advance_days" integer DEFAULT 14 NOT NULL,
	"max_per_day" integer DEFAULT 3 NOT NULL,
	"max_per_week" integer DEFAULT 9 NOT NULL,
	"paused" boolean DEFAULT false NOT NULL,
	"vacation_mode" boolean DEFAULT false NOT NULL,
	"paused_message" text,
	"blocked_dates" text,
	"auto_confirm" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "onboarding_preferences" (
	"user_id" text PRIMARY KEY NOT NULL,
	"dismissed" text DEFAULT 'none' NOT NULL,
	"remind_after" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "concierge_requests" ALTER COLUMN "status" SET DEFAULT 'requested';--> statement-breakpoint
ALTER TABLE "concierge_requests" ADD COLUMN "reference" text;--> statement-breakpoint
ALTER TABLE "concierge_requests" ADD COLUMN "plan" text;--> statement-breakpoint
ALTER TABLE "concierge_requests" ADD COLUMN "duration_minutes" integer DEFAULT 30;--> statement-breakpoint
ALTER TABLE "concierge_requests" ADD COLUMN "email" text;--> statement-breakpoint
ALTER TABLE "concierge_requests" ADD COLUMN "project_id" integer;--> statement-breakpoint
ALTER TABLE "concierge_requests" ADD COLUMN "website" text;--> statement-breakpoint
ALTER TABLE "concierge_requests" ADD COLUMN "appointment_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "concierge_requests" ADD COLUMN "meet_link" text;--> statement-breakpoint
ALTER TABLE "concierge_requests" ADD COLUMN "event_id" text;--> statement-breakpoint
ALTER TABLE "concierge_requests" ADD COLUMN "confirmed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "concierge_requests" ADD COLUMN "completed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "concierge_requests" ADD COLUMN "cancelled_reason" text;--> statement-breakpoint
ALTER TABLE "concierge_requests" ADD COLUMN "rescheduled_from_id" integer;--> statement-breakpoint
ALTER TABLE "concierge_requests" ADD COLUMN "follow_up_sent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "onboarding_preferences" ADD CONSTRAINT "onboarding_preferences_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;