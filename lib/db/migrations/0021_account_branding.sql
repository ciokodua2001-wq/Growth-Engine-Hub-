CREATE TABLE IF NOT EXISTS "account_branding" (
  "user_id" text PRIMARY KEY REFERENCES "users" ("id") ON DELETE CASCADE,
  "company_name" text,
  "logo_url" text,
  "primary_color" text,
  "secondary_color" text,
  "website" text,
  "email" text,
  "phone" text,
  "footer" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
