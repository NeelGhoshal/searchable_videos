# ADR-002: VideoDescription v1 and database design

- **Status:** Accepted (2026-12-09).
  - Decisions B to E apply from P0.
  - Decision A is frozen when P2 starts.
  - Decision C was amended on 2026-12-09 to describe the initdb bootstrap that shipped.
- **Deciders:** architect

## Context

- CLAUDE.md §5.1 and §5.2 sketch the description schema and the DB. zod v4 is the single source of truth. Gemini structured output accepts only a subset of JSON Schema.
- **Conflict:** the P0 gate needs the smoke call logged to `llm_calls`, but `001_init.sql` was scheduled for P1.
- **Budget scope:** the daily budget is per Gemini account, not per tenant. The guard has to sum spend across all tenants, and some calls have no tenant at all: smoke, eval, judge and embedding-cache fills.

## Decision A: VideoDescription v1 (`src/schemas/videoDescription.ts`, schemaVersion `'1'`)

The fields are as in §5.1, with these clarifications:

- **Timestamps** are integer seconds ≥ 0.
  - After parsing, `durationSec` is overwritten with the ffprobe value.
  - The semantic checks use ffprobe's duration.
- **`products`** holds 0 to 5 items. It may be empty only when `qualityFlags.not_a_review` is true; otherwise exactly one item has `isPrimary`.
  - With a minimum of 1, Gemini's `minItems` would force it to invent a product for the adversarial non-reviews.
- **`qualityFlags`** is an object of 5 booleans, not an array.
- **Complaints and praises:** `aspect` uses the 13-value aspect enum, and `severity` is an integer 1–5.
- **`segments.kind`:** intro | unboxing | design | features | performance | battery | camera | sound | software | comparison | pricing | verdict | sponsor | other.
- **Item shapes:**
  - `transcriptHighlights{quote, startSec, speaker|null}`
  - `onScreenText{text, startSec}`
  - `speakers{label, role: host|guest|voiceover|other}`
- **Nullable fields:**
  - `priceMentioned` is `{amount, currency (ISO-4217)} | null`.
  - `verdict.score10` is 0–10 or null.
- **Schema rules:**
  - `.nullable()`, never `.optional()`.
  - No `z.union`, discriminated unions or recursion.
  - All objects are closed.
- **JSON Schema conversion:** `z.toJSONSchema(schema, {target: 'draft-2020-12'})` produces `responseJsonSchema`.
  - Nullables come out as `anyOf [T, null]`. A LIVE test in P2 confirms that Gemini accepts this.
  - If Gemini rejects it, switch to `target: 'openapi-3.0'` with `responseSchema`. That switch changes no fields, so the version stays the same.
- **Versioning:** any field change bumps `schemaVersion`, which also invalidates the describe cache.

## Decision B: migration plan (append-only, forward-only, no down sections)

| File | Phase | Contents |
|---|---|---|
| `001_init.sql` | **P0** | `CREATE EXTENSION IF NOT EXISTS vector`, `current_tenant_id()`, `tenants`, `llm_calls` |
| `002_videos.sql` | P1 | videos only (+ `external_key`, `UNIQUE(tenant_id, external_key)`; the columns are in `docs/gates/P1.md`) |
| `003_descriptions.sql` | P2 start | video_descriptions, video_aspects |
| `004_chunks.sql` | P3/P4 | chunks, embedding_cache, HNSW + GIN |
| `005_eval.sql` | P3 | eval_queries, eval_qrels, eval_runs, eval_results |
| `006_jobs.sql` | P8 | jobs (multi-tenant claim design decided then) |

- **Amended at P1 kickoff (2026-12-09):** `video_descriptions` and `video_aspects` move from `002` to a new `003`, and the later files shift by one.
  - Why: P1 does not use those tables, and their columns (cache key, repair and `needs_review` state, aspect aggregation) are only exercised by the describe pipeline. Freezing them a phase early is the same mistake that the "Ship all of §5.2 in P0" alternative was rejected for.

- **This resolves the conflict.** P0 ships only what the ledger needs, plus one RLS table so that `withTenant` can be tested.
- Each later file needs architect approval at the start of its phase. db-retrieval authors it.
- The logical names above stay fixed even if node-pg-migrate needs a different filename prefix.

## Decision C: roles and bootstrap (amended 2026-12-09 to match the shipped code; see ADR-001 Decision 4)

`db/init/00-roles.sh` runs as the `postgres` superuser through the image's `/docker-entrypoint-initdb.d` hook. It runs on the first init of an empty volume only.

- `app_owner`: LOGIN, NOSUPERUSER, NOBYPASSRLS, and NOCREATEROLE by default. It gets ALL on the database and owns schema `public`.
- `app_user`: LOGIN, NOSUPERUSER, NOBYPASSRLS. It gets CONNECT on the database and USAGE on `public`, and it owns nothing.
- `CREATE EXTENSION vector` and `pgcrypto`.
- The passwords come from `APP_OWNER_PASSWORD` and `APP_USER_PASSWORD`. They must match `DATABASE_URL_OWNER` and `DATABASE_URL`.

After that, `pnpm db:migrate` runs the migrations as `app_owner` (`DATABASE_URL_OWNER`). Every table gets explicit per-table GRANTs in the migration that creates it. Default privileges are not used.

Grant changes ship as migrations. Role changes cannot, because `app_owner` cannot alter roles (ADR-001 Decision 4).

## Decision D: tenancy and RLS

- **`current_tenant_id()`** is `NULLIF(current_setting('app.tenant_id', true), '')::uuid` (STABLE).
  - Every tenant table gets `ENABLE` + `FORCE` RLS and one policy: `FOR ALL USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())`.
- **`tenants`** (`id uuid PK DEFAULT gen_random_uuid()`, `slug text UNIQUE NOT NULL`, `name text NOT NULL`, `created_at timestamptz NOT NULL DEFAULT now()`):
  - RLS applies on `id = current_tenant_id()`.
  - `app_user` gets SELECT only.
  - Seeds run as `app_owner` with `app.tenant_id` set to the new id, because FORCE applies to the owner too.
- **`src/db` has exactly two entry points:**
  - `withTenant(tenantId, fn)`: zod-validate the uuid, then BEGIN, `set_config('app.tenant_id', $1, true)`, `fn(trx)`, COMMIT.
  - `withSystem(fn)`: a transaction with no tenant set. If it is ever pointed at a tenant table it gets 0 rows, so a mistake fails safe rather than open.
- **System tables** have no RLS, no tenant content and no API exposure: `llm_calls`, `embedding_cache` (key + vector only, no text) and the eval tables.

## Decision E: `llm_calls`, a system table and append-only ledger

| Column | Type | Null | Notes |
|---|---|---|---|
| id | bigint GENERATED ALWAYS AS IDENTITY | PK | |
| created_at | timestamptz | NOT NULL DEFAULT now() | |
| run_id | uuid | NULL | CLI/eval run; run budget |
| tenant_id | uuid | NULL, FK tenants(id) | NULL = system call |
| backend | text | NOT NULL | CHECK `gemini_api` \| `vertex` |
| purpose | text | NOT NULL | zod `LlmPurpose` (no DB CHECK) |
| model | text | NOT NULL | requested ID |
| model_version | text | NULL | response `modelVersion` (detects re-routing) |
| prompt_version | text | NULL | e.g. `describe.v1` |
| schema_version | text | NULL | |
| request_hash | text | NULL | sha256 of the canonical request (the cache key) |
| subject_ref | text | NULL | video sha256, query id, … |
| input_tokens | integer | NOT NULL DEFAULT 0 | `promptTokenCount` |
| input_audio_tokens | integer | NOT NULL DEFAULT 0 | subset of input; audio is priced differently |
| output_tokens | integer | NOT NULL DEFAULT 0 | `candidatesTokenCount` |
| thinking_tokens | integer | NOT NULL DEFAULT 0 | `thoughtsTokenCount`, billed as output |
| cached_tokens | integer | NOT NULL DEFAULT 0 | |
| cost_usd | numeric(12,6) | NOT NULL DEFAULT 0 | from `src/llm/pricing.ts` |
| price_version | text | NULL | |
| latency_ms | integer | NULL | wall clock, including retries |
| attempts | smallint | NOT NULL DEFAULT 0 | HTTP requests sent |
| cache_hit | boolean | NOT NULL DEFAULT false | |
| status | text | NOT NULL | CHECK `ok` \| `error` \| `budget_refused` \| `aborted` |
| finish_reason | text | NULL | |
| error_code | text | NULL | HTTP status or error class |
| error | text | NULL | ≤ 2000 chars, redacted |

- **Constraints:**
  - Every token count, `cost_usd` and `attempts` is ≥ 0.
  - `CHECK (NOT cache_hit OR (attempts = 0 AND cost_usd = 0))`.
- **Indexes:** `(created_at)`, `(run_id)`, `(tenant_id, created_at)`.
- **Grants:** `app_user` gets SELECT and INSERT only (no UPDATE or DELETE), plus USAGE on the sequence.
- **Rows:**
  - There is one row per logical call. Cache hits and budget refusals get rows too.
  - "0 Gemini calls on re-run" means `sum(attempts) = 0` for that `run_id`.
  - Rows never hold prompt or response text. That is what makes a table without RLS safe here.
- **Budgets:**
  - Daily spend is `sum(cost_usd)` since UTC midnight.
  - Run spend is the sum by `run_id` plus in-process reservations for calls still in flight.
  - If the ledger is unreachable, the guard **fails closed**.
- **Contract:** `src/schemas/llmCall.ts` holds `LlmCallInsert`, `LlmPurpose`, `LlmCallStatus`, `LlmBackend` and the `LlmLedger` interface.
  - db-retrieval exports `createPgLedger(): LlmLedger` from `src/db/index.ts`.
  - `src/llm` ships an in-memory ledger for unit tests.

## Consequences

- `001_init.sql` freezes at the P0 gate, and P1 appends `002`.
- `app_user` can read every tenant's ledger rows. That exposes cost metadata only. A cost view for tenants would need a new ADR.
- **Accepted risk:** `embedding_cache` is a membership oracle. A tenant who knows an exact text can learn that it was embedded. It is accepted for the MVP, and the P8 security review revisits it.
- `jobs` needs a cross-tenant claim. That is decided in P8 and is out of scope here.

## Alternatives

- **Log the smoke call to JSONL and backfill later.** Rejected: the gate needs the ledger, and it would create a second ledger path.
- **Ship all of §5.2 in P0.** Rejected: it would freeze P1+ tables before their designs are exercised.
- **RLS on `llm_calls` with `tenant_id IS NULL OR = current`.** Rejected: the global budget guard could not see other tenants' spend.
- **`products` with a minimum of 1.** Rejected; see Decision A.
