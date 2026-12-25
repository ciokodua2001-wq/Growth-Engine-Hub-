-- Relay v0.2.12 Publishing Hub integration (additive, tenant-scoped).
-- Every row is bound to a GrowthForge project (tenant boundary); provider
-- credentials are encrypted at rest with the existing TOKEN_ENCRYPTION_KEY
-- and never returned to clients in plaintext.

CREATE TABLE IF NOT EXISTS relay_accounts (
  id serial PRIMARY KEY,
  project_id integer NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('linkedin','instagram','tiktok','facebook','youtube')),
  provider_account_id text NOT NULL,
  display_name text,
  account_metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  encrypted_tokens jsonb NOT NULL DEFAULT '{}'::jsonb,
  scopes text,
  status text NOT NULL DEFAULT 'connected',
  connected_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, provider)
);
CREATE INDEX IF NOT EXISTS relay_accounts_project_idx ON relay_accounts(project_id);

CREATE TABLE IF NOT EXISTS relay_drafts (
  project_id integer PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  state jsonb NOT NULL DEFAULT '{}'::jsonb,
  revision integer NOT NULL DEFAULT 0,
  updated_by text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS relay_assets (
  id text PRIMARY KEY,
  project_id integer NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  mime text NOT NULL,
  size_bytes bigint NOT NULL,
  kind text NOT NULL,
  duration_seconds double precision,
  storage_key text NOT NULL,
  derived_from text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS relay_assets_project_idx ON relay_assets(project_id, created_at);

CREATE TABLE IF NOT EXISTS relay_jobs (
  id text PRIMARY KEY,
  project_id integer NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  mode text NOT NULL CHECK (mode IN ('simulation','live')),
  status text NOT NULL DEFAULT 'queued',
  content_snapshot jsonb NOT NULL,
  idempotency_key text NOT NULL,
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS relay_jobs_project_idx ON relay_jobs(project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS relay_job_destinations (
  id serial PRIMARY KEY,
  job_id text NOT NULL REFERENCES relay_jobs(id) ON DELETE CASCADE,
  project_id integer NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('linkedin','instagram','tiktok','facebook','youtube')),
  provider_account_id text,
  status text NOT NULL DEFAULT 'pending',
  provider_receipt jsonb,
  provider_post_id text,
  error_code text,
  error_message text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (job_id, provider)
);
CREATE INDEX IF NOT EXISTS relay_job_destinations_project_idx ON relay_job_destinations(project_id);

CREATE TABLE IF NOT EXISTS relay_events (
  id serial PRIMARY KEY,
  project_id integer NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  job_id text REFERENCES relay_jobs(id) ON DELETE CASCADE,
  event_type text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS relay_events_project_idx ON relay_events(project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS relay_oauth_states (
  id text PRIMARY KEY,
  project_id integer NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id text NOT NULL,
  provider text NOT NULL CHECK (provider IN ('linkedin','instagram','tiktok','facebook','youtube')),
  code_verifier text,
  redirect_context jsonb NOT NULL DEFAULT '{}'::jsonb,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS relay_oauth_states_project_idx ON relay_oauth_states(project_id, provider);

CREATE TABLE IF NOT EXISTS relay_creator_tickets (
  id text PRIMARY KEY,
  project_id integer NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id text NOT NULL,
  provider_account_id text NOT NULL,
  info jsonb NOT NULL DEFAULT '{}'::jsonb,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
