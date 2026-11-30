# CLAUDE.md — searchable_videos

This project makes a library of short videos searchable in natural language. Gemini watches each video and writes a structured, schema-constrained description. Those descriptions are chunked, embedded and indexed in Postgres + pgvector, and a hybrid, agentic retrieval layer runs on top. Everything is measured against an eval set from day one.

The first target (MVP) is 25–30 public product-review videos and 60 labelled queries. It should answer questions like "which videos complain about price?" with timestamped citations.

> **Status:** greenfield. Phase 0 has not started. Update the **Current phase** line below whenever a gate passes.
>
> **Current phase:** P0

---

## 1. Non-negotiable rules

1. **Never tune retrieval without running eval.** This covers any change to `src/retrieval`, `src/embed`, `src/rerank`, `src/agent`, `prompts/`, chunking or index params. Each one needs a before/after `pnpm eval --set dev`, and the result goes in the commit body:
   ```
   Eval: dev #<id> nDCG@10 0.82 (+0.03)
   ```
2. **Never re-describe an unchanged video.** The describe cache key is `sha256(video bytes) + model + promptVersion + schemaVersion`. To reprocess, bump the prompt version, pass `--force-reprocess`, and run a dry-run cost estimate first.
3. **All LLM calls go through `src/llm`.** It handles retries, the budget guard, the cost ledger (`llm_calls`) and the caches. Lint bans importing `@google/genai` anywhere else.
4. **All DB access goes through `withTenant()` in `src/db`.** RLS is forced on every tenant table. Lint bans `pool.query` outside `src/db`.
5. **Contracts are frozen within a phase.** The contracts are `src/schemas/**` and `db/migrations/**`. Changing them needs architect approval. Migrations are append-only.
6. **Implementer agents never edit `eval/queries` or `eval/qrels`.** Only the eval agent and the human do.
7. **Use the holdout set only at gates, and at most once per gate.** If anyone tunes on holdout, refresh the holdout set.
8. **Secrets:** `.env` is gitignored and `.env.example` holds keys only. Vertex uses ADC. Never commit service-account JSON, `.env` or `data/videos/`.

## 2. Stack

| Concern | Choice |
|---|---|
| Runtime | Node 22 LTS, TypeScript strict, ESM, pnpm 10. Run with `tsx` and `node --env-file=.env` (no dotenv). |
| Video LLM | `@google/genai`. Start on a Gemini API key (Files API + YouTube URL input). Switch to Vertex + GCS in P8 via `GOOGLE_GENAI_USE_VERTEXAI=true`. |
| Models (pin in `src/config.ts`, verify in P0) | Describe + agent: `gemini-3-flash` (fallback `gemini-2.5-flash`). Judge + gold pre-labels: `gemini-3-pro`. Query rewrite: flash-lite. |
| Embeddings | `gemini-embedding-001` truncated to **768-d** (MRL), L2-normalized. `taskType` is RETRIEVAL_DOCUMENT for chunks and RETRIEVAL_QUERY for queries. Local alternative: `Xenova/bge-base-en-v1.5` behind the same `Embedder` interface. Rows are tagged with `embedding_model`; never mix models in one query. |
| Reranker | `Xenova/bge-reranker-base` (local cross-encoder) vs flash-lite listwise. Eval picks the winner. |
| DB | Docker Compose `pgvector/pgvector:pg17` (pin the digest; pgvector ≥ 0.8). Libraries: `pg`, `pgvector`, **Kysely** + `kysely-codegen`. Migrations are plain SQL run by `node-pg-migrate`. Use a named volume only. |
| Schemas | zod v4 is the single source of truth. `z.toJSONSchema()` produces Gemini's `responseJsonSchema`. |
| Async | `p-limit`. `p-retry` (exponential backoff + jitter, only on 429/5xx/ECONNRESET). `AbortSignal.timeout/any`. `stream/promises.pipeline`. `execa` for yt-dlp and ffprobe. |
| API/UI | Fastify 5 + `fastify-type-provider-zod`, SSE for `/ask`. Vite + React in `web/`. |
| Misc | pino (redacts secrets), commander CLI, lru-cache, vitest, typescript-eslint flat config, prettier. |
| System tools | yt-dlp, ffmpeg, Docker Desktop (WSL2), all installed via winget. |

> **OneDrive warning:** the repo currently lives under `OneDrive\Desktop`. Move it to `C:\dev\searchable_videos` before `pnpm install`, because OneDrive file locks break pnpm.

## 3. Repo layout

```
CLAUDE.md  docker-compose.yml  .env.example  .gitattributes (LF)  package.json
.claude/agents/*.md                    subagent definitions (see §7)
db/migrations/*.sql                    CONTRACT, append-only
prompts/{describe,agent,judge}.vN.md   front-matter `version:`
src/config.ts                          zod-validated env, fail fast
src/schemas/                           CONTRACT: VideoDescription, Chunk, API DTOs
src/llm/                               the only Gemini caller: retry, budget guard, ledger, caches
src/ingest/                            manifest → yt-dlp (streamed) → sha256 → ffprobe → Files API (poll ACTIVE)
src/describe/                          structured call → zod → semantic checks → 1 repair call
src/embed/                             chunkers doc|field|segment; Embedder gemini|local
src/db/                                pool, withTenant(), generated types
src/retrieval/ src/rerank/ src/agent/ src/eval/ src/api/ src/jobs/ src/cli/
eval/{queries,qrels,gold,reports}/     JSONL in git is the source of truth; eval agent only
data/                                  gitignored except manifest.csv
test/{unit,int,fixtures}  web/  docs/{adr,gates,notes}/
```

## 4. Commands

These are planned scripts. Create them in P0 and keep this list accurate.

| Command | What it does |
|---|---|
| `pnpm check` | Typecheck + lint + unit tests. No network, no DB. **Required before every commit.** |
| `pnpm test:int` | Integration tests against the compose DB. Includes the RLS leak tests. |
| `LIVE=1 pnpm test:live` | A few real Gemini calls. All other tests use `test/fixtures/gemini`. |
| `pnpm db:up` / `pnpm db:migrate` / `pnpm db:codegen` | Start the DB, run migrations, regenerate types. |
| `pnpm ingest` | Ingest the videos listed in the manifest. |
| `pnpm describe [--dry-run] [--force-reprocess]` | Generate descriptions. |
| `pnpm embed` | Chunk and embed descriptions. |
| `pnpm eval [--set dev\|holdout]` | Run eval. `pnpm eval:compare <runA> <runB>` compares two runs. `pnpm eval:load` copies JSONL into the DB. |
| `pnpm dev:api` / `pnpm dev:web` | Start the API / the UI. |

## 5. Key designs

### 5.1 VideoDescription (`src/schemas/videoDescription.ts`, schemaVersion `'1'`)

**Fields:**
- `title`, `oneLiner`, `summary` (300–1500 chars), `language` (BCP-47), `durationSec`
- `contentType`: review | comparison | unboxing | long_term | first_impressions | sponsored_ad | other
- `products[1..5]`: name, brand, category, modelNumber, isPrimary, priceMentioned{amount, currency}
- `topics[≤10]`
- `aspectSentiments[≤13]`: aspect, polarity, intensity 1–5, evidence, startSec
  - aspect enum: price, value, build_quality, durability, performance, battery, design, usability, software, sound, camera, customer_service, other
  - polarity: positive | negative | mixed | neutral
- `complaints[≤15]`, `praises[≤15]`: text, aspect, severity, startSec
- `verdict`: recommendation (buy | buy_with_caveats | skip | unclear), score10, audience
- `segments[≤20]`: startSec, endSec, kind, description
- `transcriptHighlights[≤12]`, `onScreenText[≤20]`, `speakers[≤5]`
- `sponsorship`: sponsored, sponsor
- `qualityFlags`: no_speech, music_only, non_english, not_a_review, low_audio

**Schema rules:**
- Use `.nullable()`, never `.optional()`.
- No unions and no recursion (stay inside Gemini's schema subset).

**Call settings:** `responseMimeType: 'application/json'` + `responseJsonSchema`, thinking low, `mediaResolution` LOW when the video is over 120s.

**Semantic checks after parsing:**
- every timestamp ≤ duration
- segments ordered and non-overlapping
- exactly one `isPrimary` product
- every complaint's aspect also appears in aspectSentiments as negative or mixed

If any check fails, make one repair call. If it still fails, set `valid=false` and mark it `needs_review`.

### 5.2 Database

**Roles:**
- `app_owner` owns the tables and runs migrations.
- `app_user` is the runtime role: not the owner, no BYPASSRLS.

**Tables:**
- `tenants`
- `videos`: `UNIQUE(tenant_id, content_sha256)`
- `video_descriptions`
  - Holds the jsonb description, valid flag, cost and latency, `is_current`.
  - Denormalized filter columns: brand, category, content_type, recommendation, sponsored.
- `video_aspects`: PK (video_id, aspect), btree on (tenant_id, aspect, polarity). This turns "complains about price" into a filter.
- `chunks`
  - Columns: strategy, field, start/end sec, contextual `header` ("Brand | Product | field"), content, `embedding vector(768)`, embedding_model
  - Plus a generated `tsv`: header weighted A, content weighted B.
- `embedding_cache`: global, content-addressed.
- `llm_calls`: the cost ledger.
- `jobs`: claimed with `FOR UPDATE SKIP LOCKED`.
- Eval tables: `eval_queries`, `eval_qrels` (grade 0–3), `eval_runs`, `eval_results`.

**Indexes:**
- Partial HNSW per (strategy, embedding_model): `vector_cosine_ops`, `m=16, ef_construction=128`.
- GIN on `tsv`.
- Per query: `SET LOCAL hnsw.ef_search = 100; SET LOCAL hnsw.iterative_scan = relaxed_order;`. Tune `ef_search` only via eval.

**RLS:** `ENABLE` + `FORCE` on every tenant table, with the policy `tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid`. `withTenant` runs `set_config('app.tenant_id', $1, true)` inside a transaction. If no tenant is set, queries return zero rows.

**Hybrid query (one SQL statement):**
1. `vec`: top 50 by vector distance.
2. `fts`: top 50 by `websearch_to_tsquery` / `ts_rank_cd`.
3. FULL JOIN the two.
4. Score with RRF: `Σ 1/(60+rank)`.
5. Apply metadata filters.
6. Collapse to one row per video, keeping the best chunk and its `start_sec` for the citation.

### 5.3 Chunking strategies (compared in P5, decision recorded in ADR-003)

All three use the contextual header.
- `doc`: one card per video.
- `field`: one chunk each for summary, complaints, praises, aspects, products, onScreen, highlights.
- `segment`: one chunk per timestamped segment.

### 5.4 Agentic retrieval (P6)

**Tools:** Gemini function calling with:
- `search_videos(query, filters{brand, category, aspect, polarity, contentType, sponsored, maxDurationSec}, mode, k)`
- `get_video(id, fields[])`
- `list_facets()`

**Flow:**
- The model picks its own filters and query rewrites.
- Rerank the top 30 down to 10.
- Grounded answers cite `[videoId@mm:ss]`.

**Budgets:**
- ≤ 4 tool calls and ≤ 20k input tokens per query.
- 8s deadline via AbortController, propagated to Gemini and the DB.
- When a budget runs out, fall back to plain hybrid search.

## 6. Step-by-step build plan

At every gate:
- Measure on the MVP corpus.
- The **reviewer-qa** agent runs a review and an eval report.
- The **architect** signs off in `docs/gates/PN.md`.
- Then update **Current phase** at the top of this file.

### P0 Setup
1. Move the repo out of OneDrive.
2. Scaffold pnpm, tsconfig, eslint (including the import/query bans), prettier, vitest, `.gitattributes`, `docker-compose.yml`, `.env.example`, `src/config.ts`.
3. Wire up the `pnpm check` and DB scripts.
4. Write ADRs 001–004: stack, schema, chunking, eval.
5. Make one Gemini smoke call through `src/llm` and log it to `llm_calls`.

**Gate:**
- The compose DB is healthy.
- `pnpm check` is green on a clean clone.
- The smoke call shows up in the ledger.

### P1 Ingest
1. `data/manifest.csv`: 30 public review videos, 30–240s each.
   - ≥ 8 brands and ≥ 5 categories
   - ≥ 1 non-English video
   - ≥ 3 videos with clear price complaints
   - 2 adversarial non-reviews
2. Write migration `001_init.sql`.
3. Download with yt-dlp (≤ 720p): streamed, sha256 computed in-stream, ffprobe for duration.
4. Upload to the Files API and track the 48h expiry. Use `p-limit(3)`. If an upload fails, fall back to passing the YouTube URL.

**Gate:**
- 30/30 videos ingested.
- A re-run performs 0 downloads and 0 uploads.
- One failure does not abort the batch.
- Total ingest takes < 10 min.

### P2 Describe
1. Write the `describe.v1` prompt and the structured call.
2. Add zod parsing, semantic checks and the repair call.
3. Add the cache, `p-limit(4)` + `p-retry`, and a `--dry-run` cost estimate via `countTokens`.
4. Populate `video_aspects`.
5. In parallel, the eval agent writes gold descriptions for 5 videos.

**Gate:**

| Metric | Threshold |
|---|---|
| Schema-valid on first try | ≥ 98% |
| Valid or flagged after repair | 100% |
| Semantic checks pass | ≥ 95% |
| Aspect-polarity accuracy vs gold | ≥ 0.85 |
| Complaint recall vs gold | ≥ 0.80 |
| Average cost per video | ≤ $0.03 |
| p95 latency per video | ≤ 60s |
| Gemini calls on re-run | 0 |

### P3 Eval harness
This starts during P2. **No retrieval tuning happens before this gate passes.**

1. Write 60 queries, split 40 dev / 20 holdout:

   | Intent | Queries |
   |---|---|
   | Aspect complaint/praise | 15 |
   | Brand/product | 10 |
   | Paraphrase | 15 |
   | Comparative | 8 |
   | Negation | 6 |
   | Visual/on-screen | 6 |

2. Build graded qrels (0–3): pool the union of each strategy's top 20, pre-label with Gemini Pro, then a human verifies.
3. Write pure, unit-tested functions for recall@k, MRR@10 and nDCG@10.
4. Build the LLM judge:
   - Faithfulness = supported claims / total claims. Also measure citation precision.
   - Calibrate it against 30 answers scored by a human.
5. `pnpm eval` writes `eval_runs` plus a markdown report.

**Gate:**
- Metric unit tests 100% pass.
- Judge-human agreement ≥ 0.85.
- Every query has a grade ≥ 2 video.
- A dev-set run takes < 3 min.

### P4 Embed, index and baseline
1. Build the three chunkers and the cached, batched (≤ 100) embedder.
2. Build the HNSW indexes and a vector-only search CLI.
3. Seed 2 tenants and write an RLS leak test for every tenant table.
4. Record a baseline eval run for each chunking strategy.

**Gate:**
- 100% of chunks embedded. A re-run makes 0 embed calls.
- ANN vs exact top-10 overlap ≥ 0.98.
- Cross-tenant leak = 0 rows.
- p95 vector query ≤ 50ms, not counting query embedding.

### P5 Hybrid search and chunking comparison
1. Add FTS, RRF (k=60, depth 50), metadata filters and the collapse to one row per video.
2. Run the grid {doc, field, segment, field+segment} × {vector, fts, hybrid} × ef_search {40, 100, 200}.
3. Put the results table in ADR-003.

**Gate (best config, on holdout):**
- recall@10 ≥ 0.85, MRR@10 ≥ 0.70, nDCG@10 ≥ 0.75.
- Hybrid beats the best single mode by ≥ +0.02 nDCG, or the ADR explains why not.
- p95 ≤ 100ms in the DB, ≤ 400ms including query embedding.

### P6 Agentic retrieval and rerank
1. Build the tools, agent loop, budgets, fallback, reranker and grounded answers with citations (§5.4).
2. api-ui builds against a stub `Retriever` in parallel.

**Gate:**

| Metric | Threshold |
|---|---|
| nDCG@10 | ≥ P5 best + 0.03 |
| recall@10 on aspect queries | ≥ 0.90 |
| Faithfulness | ≥ 0.90 |
| Citation precision | ≥ 0.95 |
| p95 end-to-end | ≤ 6s |
| First token | ≤ 2s |
| Cost per query | avg ≤ $0.01, hard cap $0.03, 0 cap violations |

Keep the reranker only if it adds ≥ +0.03 MRR for ≤ +300ms p95.

### P7 API and UI
1. Endpoints: `POST /v1/search`, `POST /v1/ask` (SSE), `GET /v1/videos/:id`.
2. The API key maps to a tenant, which flows into `withTenant`. A client disconnect aborts the whole pipeline.
3. UI: search box, facet chips, timestamp deep-links (`&t=`), streamed answer with citations.

**Gate:**
- Contract tests are green.
- Upstream aborts within ≤ 200ms of a disconnect.
- With 5 concurrent users, p95 ≤ 6s.
- API-level cross-tenant test returns 0 rows.

### P8 Hardening
1. Jobs worker for describe and embed.
2. Gemini Batch API path for runs over 100 videos.
3. Vertex/GCS switch.
4. Rate limiting and a daily budget circuit breaker.
5. Synthetic scale test: 50k chunks across 20 tenants, with no Gemini calls.
6. Runbook and a security review.

**Gate:**
- Filtered ANN recall vs exact ≥ 0.95 at scale, with p95 ≤ 150ms.
- Holdout metrics within 0.02 of P6.
- The budget breaker trips in a test.
- Clean-clone bootstrap ≤ 15 min.
- Security review has 0 high findings.

## 7. Multi-agent distribution

The agents are defined in `.claude/agents/`. Planning and architecture always run on **Opus 5.5 at xhigh effort**.

| Agent | Model | Effort | Owns (write access) | Phases |
|---|---|---|---|---|
| `architect` | Opus 5.5 | **xhigh** | `docs/adr`, `docs/gates`, `CLAUDE.md`, `src/schemas`; approves `db/migrations` | P0 lead, start of every phase, escalations, gate sign-off |
| `ingest-describe` | Sonnet 5.5 | high | `src/ingest`, `src/describe`, `src/llm`, `prompts/describe*` | P1, P2, P8 (Batch API, Vertex) |
| `db-retrieval` | Sonnet 5.5 | high | `db/migrations` (authoring), `src/db`, `src/embed`, `src/retrieval`, `src/jobs` | P1 (migrations), P3 (build only), P4, P5, P8 |
| `eval` | Sonnet 5.5 | high | `eval/**`, `src/eval`, `prompts/judge*` | P2 (gold), P3, every gate |
| `agent-retrieval` | Opus 5.5 | high | `src/agent`, `src/rerank`, `prompts/agent*` | P6 |
| `api-ui` | Sonnet 5.5 | medium | `src/api`, `web/` | P6 (skeleton), P7 |
| `reviewer-qa` | Opus 5.5 | high | none: read-only, may run tests and eval | end of every phase, P8 |
| `scout` | Haiku 5.5 | low | `data/manifest.csv`, `docs/notes` | P0–P1 dataset, summaries, chores |

### Parallelism map
∥ means run in parallel, → means sequential.

| Phase | Agents |
|---|---|
| P0 | architect ∥ scout |
| P1 | ingest-describe ∥ db-retrieval (migrations) ∥ scout |
| P2 | ingest-describe ∥ eval (gold) |
| P3 | eval ∥ db-retrieval (chunkers and embedder, no tuning) |
| P4 | db-retrieval → eval |
| P5 | db-retrieval ⇄ eval, as a sequential loop |
| P6 | agent-retrieval ∥ api-ui (stub `Retriever`) |
| P7 | api-ui ∥ eval |
| P8 | db-retrieval ∥ ingest-describe → reviewer-qa → architect |

### Delegation thresholds

**Do it inline** (no subagent) when **all** of these hold:
- ≤ 2 files
- ≤ 80 LOC
- one owned directory
- no contract or dependency change

**Spawn a subagent** when **any** of these holds:
- ≥ 3 files or > 150 LOC
- > 15 exploratory reads expected
- long-running work (a batch describe, the eval grid)
- the work is in another agent's owned directory

For 80–150 LOC: do it inline if the context is already loaded, otherwise delegate.

**Fan out in parallel** only when **all** of these hold:
- write sets are disjoint
- contracts are frozen for the phase
- each task has its own test command

**Concurrency cap:** at most 5 agents at once: 3 writers + 1 reviewer-qa + 1 scout.

**Run sequentially** for:
- contract changes: architect approves → one writer → then dependents
- any task that consumes another task's output
- anything touching eval labels

### Escalation ladder
1. 2 failed attempts at the same test or gate → raise effort one step (low → medium → high → xhigh).
2. 2 more failures → raise the model one step (Haiku → Sonnet → Opus).
3. Opus at xhigh still fails → **stop and ask the user.**

**Go straight to `architect`** when:
- a primary metric regresses vs the last accepted run: > 0.02 on nDCG@10, recall@10 or MRR, or > 0.03 on faithfulness
- a cost or latency gate is missed by > 20%
- any RLS or secret issue appears
- a contract change is proposed

**De-escalate to `scout` (Haiku, low)** for renames, formatting, fixture regeneration and report summaries.

### Handoff contract
Every agent returns ≤ 300 words, in this format:
```
STATUS: done | partial | blocked
CHANGED: path (+add/-del) ...
CONTRACTS: none | <diff summary; architect-approved y/n>
VERIFIED: pnpm check pass/fail; test:int pass/fail; eval run #id Δ nDCG/recall/MRR/faithfulness (if retrieval-affecting)
COST: $ LLM API spent
RISKS/OPEN: ...
NEXT: proposed task + owner
```
`done` requires `pnpm check` to pass. Retrieval-affecting work also requires an eval delta.

## 8. Cost and budget controls

- **Env budgets.** The guard in `src/llm` refuses a call *before* it would exceed one:
  - `BUDGET_RUN_USD=2`
  - `BUDGET_DAILY_USD=5`
  - `QUERY_HARD_CAP_USD=0.03`
- **`--dry-run` first.** Any describe batch over 5 videos needs a dry-run estimate. Runs over 100 videos use the Batch API.
- **Embedding cache.** The key is `sha256(text) + model + dims + taskType`. Query embeddings also go in an in-process LRU of 1k entries.
- **Judge cache and cap.** Judge results are cached by (answer hash, judge version). Judge spend is capped at $0.50 per eval run.

## 9. Testing, commits and Windows

**Required tests:**
- metric functions
- RRF
- chunker snapshots
- zod → JSON schema round-trip
- RLS leak (every tenant table)
- abort propagation
- retry with fake timers
- budget guard

A new module ships with its tests in the same commit.

**Commits:**
- Conventional Commits, on branch `phase/N-slug`.
- One logical change per commit, and `pnpm check` green.
- Retrieval commits include the eval line from §1.

**Windows:**
- No bash-only package scripts.
- Use `node:path` everywhere.
- Force LF via `.gitattributes`.
- Docker named volumes only.
