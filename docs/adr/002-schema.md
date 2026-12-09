# ADR-002: VideoDescription v1 and database design

- **Status:** Accepted (2026-12-09).
  - Decisions B to E apply from P0.
  - Decision A was amended and frozen at P2 T0 (2026-12-09). The amendment adds the semantic checks S1–S6 (S6 is new), the nullable fields, the language rule, bounds and the Gemini JSON Schema subset.
  - Decision C was amended on 2026-12-09 to describe the initdb bootstrap that shipped.
  - Decision A was amended again at P2 T5 (2026-12-09): Gemini receives a **served schema**, which is the contract minus `minItems`/`maxItems`. See "Amendment to Decision A" below.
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
  - **Only JSON-Schema-expressible constraints** (enum, min/max, `minLength`/`maxLength`, `maxItems`). No zod-only refinements, so "schema-valid" means valid against exactly what Gemini was given. Every cross-field rule is a semantic check. (**Amended at P2 T5:** "schema-valid" now means valid against the full zod contract; see the served-schema amendment below.)
  - Every integer has explicit bounds (timestamps 0–86,400). Otherwise zod emits ±2^53.
- **Nullable fields (amended at P2 T0):** only `products[].brand`, `products[].modelNumber`, `products[].priceMentioned`, `verdict.score10`, `sponsorship.sponsor` and `transcriptHighlights[].speaker`. Every `startSec` is a non-null integer.
- **Language (amended at P2 T0):** all free text is in English, translated when needed. `language` is the primary spoken language as BCP-47, and `qualityFlags.non_english` is set when it is not English.
- **Semantic checks (amended at P2 T0).** They are pure, frozen with the contract as `semanticChecks(d, durationSec)`, and shared by describe and gold validation. That way the implementer that is graded on them cannot redefine them, and the gold files pass the same rules.
  - S1: `durationSec` equals the probed value (`ceil(duration_ms / 1000)`, which overwrites the model's), and every timestamp is ≤ it.
  - S2: segments are ordered, each has `startSec < endSec`, and they do not overlap.
  - S3: a non-empty `products` has exactly one `isPrimary`.
  - S4: an empty `products` requires `qualityFlags.not_a_review`.
  - S5: every complaint's aspect is in `aspectSentiments` as negative or mixed.
  - S6 (**new**): the `aspectSentiments` aspects are unique, because the `video_aspects` PK is `(video_id, aspect)`.
  - Errors are `CheckError{code: schema|S1..S6, path, message}` and are stored in `video_descriptions.check_errors`.
- **JSON Schema conversion:** `videoDescriptionJsonSchema()` is `z.toJSONSchema(schema, {target: 'draft-2020-12'})` without the root `$schema` annotation. It produces `responseJsonSchema`.
  - Nullables come out as `anyOf [T, {type: null}]`. Zod compacts a constraint-free nullable to a `type` array, which Gemini documents; v1 has none.
  - The function asserts a keyword allowlist: `type`, `description`, `properties`, `required`, `additionalProperties: false`, `items`, `enum`, `minimum`, `maximum`, `minItems`, `maxItems`, `minLength`, `maxLength`, and `anyOf` only in the nullable form. A `$ref`, `$defs`, `pattern`, `format` or `allOf` fails `pnpm check`.
  - Gemini strips `minLength`/`maxLength` without enforcing them (structured-output docs, read 2026-12-09). Zod enforces them after the call, so an over-long `summary` counts as not schema-valid on the first try. The field descriptions state the limits for the model.
  - A LIVE test in P2 confirms that Gemini accepts the schema. If Gemini rejects it, switch to `target: 'openapi-3.0'` with `responseSchema`. That switch changes no fields and no validation, so the version stays the same. (**Superseded at P2 T5** by the served-schema amendment below.)
- **Versioning:** any change to the emitted JSON Schema bumps `schemaVersion`, field descriptions included, because they steer the model. That also invalidates the describe cache.

## Amendment to Decision A (P2 T5, 2026-12-09): the served schema

- **Evidence.** The P2 live test sent the contract schema (`videoDescriptionJsonSchema()`) as `responseJsonSchema`. `gemini-4-neon`, `gemini-4-carbon` and `gemini-3-flash-preview` all rejected it with `400 INVALID_ARGUMENT: too many states for serving`. Probing showed that removing only `minItems`/`maxItems` is enough: all 3 models accept that schema (live schema test 3/3).
- **Decision (approved by the architect).** Gemini receives `servingSchema(videoDescriptionJsonSchema())` from `src/llm/servingSchema.ts`, with `SERVING_LEVEL = 1`. That is the contract minus `minItems` and `maxItems`, and nothing else. Types, enums, `required`, nullability, `minimum`/`maximum`, `minLength`/`maxLength` and every description are kept.
  - **The contract is unchanged.** That covers zod, `videoDescriptionJsonSchema()`, its keyword allowlist and `schemaVersion '1'`. Zod validates every output against the full contract.
  - Every prompt that uses the schema (`describe.vN`, `gold.vN`) states all the list caps in a "Size limits" section.
- **What "schema-valid on first try" now measures.** It means the first output satisfies the full zod contract.
  - Gemini constrains types, enums, required fields, nullability and numeric bounds.
  - List caps and string lengths depend on the model following the prompt, and zod catches a miss.
  - This replaces "valid against exactly what Gemini was given". The model now carries more of the load, so the threshold stays at ≥ 98% (30/30).
- **Versioning.** The served schema belongs to the request recipe, not to the stored contract.
  - `schemaVersion` still versions the contract: any change to `videoDescriptionJsonSchema()`, descriptions included.
  - A change to `SERVING_LEVEL` or `SERVING_STRIPS` needs architect approval. It also bumps the prompt version of every caller (`describe.vN`, `gold.vN`), so that the cache key changes. The unit test pins level 1 and the exact strip.
  - The same rule covers the rest of the recipe outside the prompt file: `variableText`, `repairText`, the thinking level, `maxOutputTokens` and the media-resolution rule.
  - No stored row is affected. Level 0 never produced an output, so every v1 description so far was generated with level 1.
- **Why not the planned fallback** (`target: 'openapi-3.0'` with `responseSchema`):
  - The error is about the size of the decoding automaton, not about unsupported keywords. The same caps would compile to the same states.
  - `servingSchema` keeps one schema format and adds one pure, tested transform.
  - The fallback was not probed. If level 1 is ever rejected, probe `openapi-3.0` before raising the level.
- **Rejected: a per-request `maximum: durationSec` on timestamps.** The decoder would clamp the model's timestamps. That hides exactly the error S1 measures, as post-parse clamping would. It would also put per-video data into the stable prefix, ahead of the video.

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
