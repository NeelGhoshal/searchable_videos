-- 003_descriptions.sql (P2 T1). Forward-only; migrations are append-only (CLAUDE.md §1.5).
-- Contract C2 in docs/gates/P2.md (frozen at T0; the architect approves this file).
-- Runs as app_owner. No "Down Migration" section on purpose.
--
-- video_descriptions: one row per describe attempt-set, keyed by the describe
-- cache key (rule 2). At most one row per video is current. A needs_review row
-- stores the raw model text instead of a description.
-- video_aspects: derived projection of the current VALID description; replaced
-- in the transaction that flips is_current (see createPgDescriptionStore).

-- Target for the composite FKs below, so child rows cannot cross tenants.
ALTER TABLE videos ADD CONSTRAINT videos_tenant_id_id_key UNIQUE (tenant_id, id);

CREATE TABLE video_descriptions (
  id                  uuid           PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid           NOT NULL REFERENCES tenants (id),
  video_id            uuid           NOT NULL,
  content_sha256      text           NOT NULL,
  cache_key           text           NOT NULL,
  model               text           NOT NULL,
  model_version       text,
  prompt_version      text           NOT NULL,
  schema_version      text           NOT NULL,
  status              text           NOT NULL,
  valid               boolean        GENERATED ALWAYS AS (status <> 'needs_review') STORED,
  description         jsonb,
  raw_output          text,
  check_errors        jsonb          NOT NULL DEFAULT '[]'::jsonb,
  first_schema_valid  boolean        NOT NULL,
  first_checks_passed boolean,
  repair_attempted    boolean        NOT NULL,
  cost_usd            numeric(12, 6) NOT NULL,
  latency_ms          integer        NOT NULL,
  is_current          boolean        NOT NULL DEFAULT false,
  brand               text,
  category            text,
  content_type        text,
  recommendation      text,
  sponsored           boolean,
  created_at          timestamptz    NOT NULL DEFAULT now(),

  CONSTRAINT video_descriptions_video_fk
    FOREIGN KEY (tenant_id, video_id) REFERENCES videos (tenant_id, id),
  CONSTRAINT video_descriptions_tenant_cache_key_key UNIQUE (tenant_id, cache_key),
  CONSTRAINT video_descriptions_tenant_id_id_key     UNIQUE (tenant_id, id),

  CONSTRAINT video_descriptions_content_sha256_hex CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT video_descriptions_cache_key_hex      CHECK (cache_key ~ '^[0-9a-f]{64}$'),
  CONSTRAINT video_descriptions_status_valid
    CHECK (status IN ('ok', 'repaired', 'needs_review')),
  CONSTRAINT video_descriptions_description_present
    CHECK (status = 'needs_review' OR description IS NOT NULL),
  CONSTRAINT video_descriptions_raw_output_iff_no_description
    CHECK ((description IS NULL) = (raw_output IS NOT NULL)),
  -- The semantic checks always run on a schema-valid first output.
  CONSTRAINT video_descriptions_first_checks_iff_schema_valid
    CHECK (first_schema_valid = (first_checks_passed IS NOT NULL)),
  CONSTRAINT video_descriptions_cost_nonnegative    CHECK (cost_usd >= 0),
  CONSTRAINT video_descriptions_latency_nonnegative CHECK (latency_ms >= 0),
  CONSTRAINT video_descriptions_content_type_valid
    CHECK (content_type IS NULL OR content_type IN
      ('review', 'comparison', 'unboxing', 'long_term', 'first_impressions', 'sponsored_ad', 'other')),
  CONSTRAINT video_descriptions_recommendation_valid
    CHECK (recommendation IS NULL OR recommendation IN
      ('buy', 'buy_with_caveats', 'skip', 'unclear'))
);

-- At most one current description per video.
CREATE UNIQUE INDEX video_descriptions_one_current_idx
  ON video_descriptions (video_id) WHERE is_current;

ALTER TABLE video_descriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE video_descriptions FORCE ROW LEVEL SECURITY;

CREATE POLICY video_descriptions_tenant_isolation ON video_descriptions
  FOR ALL
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- Rows are immutable except for the is_current flip. No DELETE.
GRANT SELECT, INSERT ON video_descriptions TO app_user;
GRANT UPDATE (is_current) ON video_descriptions TO app_user;

CREATE TABLE video_aspects (
  tenant_id       uuid     NOT NULL,
  video_id        uuid     NOT NULL,
  description_id  uuid     NOT NULL,
  aspect          text     NOT NULL,
  polarity        text     NOT NULL,
  intensity       smallint NOT NULL,
  start_sec       integer  NOT NULL,
  complaint_count smallint NOT NULL DEFAULT 0,
  praise_count    smallint NOT NULL DEFAULT 0,

  CONSTRAINT video_aspects_pkey PRIMARY KEY (video_id, aspect),
  CONSTRAINT video_aspects_tenant_fk
    FOREIGN KEY (tenant_id) REFERENCES tenants (id),
  CONSTRAINT video_aspects_video_fk
    FOREIGN KEY (tenant_id, video_id) REFERENCES videos (tenant_id, id),
  CONSTRAINT video_aspects_description_fk
    FOREIGN KEY (tenant_id, description_id) REFERENCES video_descriptions (tenant_id, id),

  CONSTRAINT video_aspects_aspect_valid CHECK (aspect IN (
    'price', 'value', 'build_quality', 'durability', 'performance', 'battery', 'design',
    'usability', 'software', 'sound', 'camera', 'customer_service', 'other')),
  CONSTRAINT video_aspects_polarity_valid
    CHECK (polarity IN ('positive', 'negative', 'mixed', 'neutral')),
  CONSTRAINT video_aspects_intensity_range   CHECK (intensity BETWEEN 1 AND 5),
  CONSTRAINT video_aspects_start_sec_nonneg  CHECK (start_sec >= 0),
  CONSTRAINT video_aspects_complaint_count_nonneg CHECK (complaint_count >= 0),
  CONSTRAINT video_aspects_praise_count_nonneg    CHECK (praise_count >= 0)
);

-- "Which videos complain about price?" becomes a filter on this index.
CREATE INDEX video_aspects_tenant_aspect_polarity_idx
  ON video_aspects (tenant_id, aspect, polarity);

ALTER TABLE video_aspects ENABLE ROW LEVEL SECURITY;
ALTER TABLE video_aspects FORCE ROW LEVEL SECURITY;

CREATE POLICY video_aspects_tenant_isolation ON video_aspects
  FOR ALL
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- Derived projection: replaced wholesale on promote.
GRANT SELECT, INSERT, DELETE ON video_aspects TO app_user;
