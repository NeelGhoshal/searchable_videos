-- 001_init.sql (P0). Forward-only; migrations are append-only (CLAUDE.md §1.5).
-- Scope per ADR-002 Decision B: extension, current_tenant_id(), tenants, llm_calls.
-- Runs as app_owner (see db/init/00-roles.sh for role bootstrap).
-- Note: no "Down Migration" section on purpose.

CREATE EXTENSION IF NOT EXISTS vector;

-- Tenant scoping helper: unset or empty app.tenant_id yields NULL, so every
-- tenant policy evaluates to NULL (no rows) instead of erroring.
CREATE FUNCTION current_tenant_id() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid $$;

-- ---------------------------------------------------------------------------
-- tenants: RLS table (ADR-002 Decision D). app_user may only SELECT.
-- Seeds run as app_owner with app.tenant_id set to the new id (FORCE applies
-- to the owner too).
-- ---------------------------------------------------------------------------
CREATE TABLE tenants (
  id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  slug       text        NOT NULL UNIQUE,
  name       text        NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;

CREATE POLICY tenants_isolation ON tenants
  FOR ALL
  USING (id = current_tenant_id())
  WITH CHECK (id = current_tenant_id());

GRANT SELECT ON tenants TO app_user;

-- ---------------------------------------------------------------------------
-- llm_calls: system table, append-only cost ledger (ADR-002 Decision E).
-- No RLS: the global budget guard must sum spend across tenants, and rows
-- never hold prompt or response text. app_user: SELECT + INSERT only.
-- ---------------------------------------------------------------------------
CREATE TABLE llm_calls (
  id                 bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  created_at         timestamptz NOT NULL DEFAULT now(),
  run_id             uuid,
  tenant_id          uuid        REFERENCES tenants (id),
  backend            text        NOT NULL CHECK (backend IN ('gemini_api', 'vertex')),
  purpose            text        NOT NULL,
  model              text        NOT NULL,
  model_version      text,
  prompt_version     text,
  schema_version     text,
  request_hash       text,
  subject_ref        text,
  input_tokens       integer     NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  input_audio_tokens integer     NOT NULL DEFAULT 0 CHECK (input_audio_tokens >= 0),
  output_tokens      integer     NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  thinking_tokens    integer     NOT NULL DEFAULT 0 CHECK (thinking_tokens >= 0),
  cached_tokens      integer     NOT NULL DEFAULT 0 CHECK (cached_tokens >= 0),
  cost_usd           numeric(12, 6) NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
  price_version      text,
  latency_ms         integer,
  attempts           smallint    NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  cache_hit          boolean     NOT NULL DEFAULT false,
  status             text        NOT NULL CHECK (status IN ('ok', 'error', 'budget_refused', 'aborted')),
  finish_reason      text,
  error_code         text,
  error              text        CHECK (char_length(error) <= 2000),
  CONSTRAINT llm_calls_cache_hit_free CHECK (NOT cache_hit OR (attempts = 0 AND cost_usd = 0))
);

CREATE INDEX llm_calls_created_at_idx        ON llm_calls (created_at);
CREATE INDEX llm_calls_run_id_idx            ON llm_calls (run_id);
CREATE INDEX llm_calls_tenant_created_at_idx ON llm_calls (tenant_id, created_at);

GRANT SELECT, INSERT ON llm_calls TO app_user;
GRANT USAGE ON SEQUENCE llm_calls_id_seq TO app_user;
