-- 002_videos.sql (P1 T1). Forward-only; migrations are append-only (CLAUDE.md §1.5).
-- Contract C2 in docs/gates/P1.md (frozen at T0; the architect approves this file).
-- Runs as app_owner. No "Down Migration" section on purpose.
--
-- videos: one row per ingested video, written only after a successful download
-- and probe. The local file is data/videos/<content_sha256>.<ext>; the path is
-- derived, never stored. updated_at is set by the store; there is no trigger.

CREATE TABLE videos (
  id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid        NOT NULL REFERENCES tenants (id),
  external_key      text        NOT NULL,
  source_url        text        NOT NULL,
  content_sha256    text        NOT NULL,
  bytes             bigint      NOT NULL,
  duration_ms       integer     NOT NULL,
  width             integer,
  height            integer,
  mime_type         text        NOT NULL,
  remote_backend    text,
  remote_name       text,
  remote_uri        text,
  remote_expires_at timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT videos_tenant_external_key_key   UNIQUE (tenant_id, external_key),
  CONSTRAINT videos_tenant_content_sha256_key UNIQUE (tenant_id, content_sha256),

  CONSTRAINT videos_external_key_format CHECK (external_key ~ '^[A-Za-z0-9_-]{11}$'),
  CONSTRAINT videos_content_sha256_hex  CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT videos_bytes_positive      CHECK (bytes > 0),
  CONSTRAINT videos_duration_positive   CHECK (duration_ms > 0),
  CONSTRAINT videos_width_positive      CHECK (width > 0),
  CONSTRAINT videos_height_positive     CHECK (height > 0),
  CONSTRAINT videos_dims_paired         CHECK ((width IS NULL) = (height IS NULL)),

  CONSTRAINT videos_remote_backend_valid
    CHECK (remote_backend IN ('gemini_files', 'youtube_url', 'gcs')),
  -- Backend and uri are set together.
  CONSTRAINT videos_remote_uri_paired
    CHECK ((remote_backend IS NULL) = (remote_uri IS NULL)),
  -- No remote: no name and no expiry either.
  CONSTRAINT videos_remote_absent_clean
    CHECK (remote_backend IS NOT NULL OR (remote_name IS NULL AND remote_expires_at IS NULL)),
  CONSTRAINT videos_remote_gemini_files_complete
    CHECK (remote_backend <> 'gemini_files'
           OR (remote_name IS NOT NULL AND remote_expires_at IS NOT NULL)),
  CONSTRAINT videos_remote_youtube_url_bare
    CHECK (remote_backend <> 'youtube_url'
           OR (remote_name IS NULL AND remote_expires_at IS NULL))
);

-- RLS: ENABLE + FORCE with the ADR-002 Decision D policy (same shape as 001).
ALTER TABLE videos ENABLE ROW LEVEL SECURITY;
ALTER TABLE videos FORCE ROW LEVEL SECURITY;

CREATE POLICY videos_tenant_isolation ON videos
  FOR ALL
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- app_user: SELECT, INSERT, UPDATE. No DELETE.
GRANT SELECT, INSERT, UPDATE ON videos TO app_user;
