# ADR-001: Stack and toolchain

- **Status:** Accepted (2026-12-09).
  - The model IDs in Decision 3 were **verified on 2026-12-09** by `pnpm smoke` against the live API.
  - `gemini-4-carbon` (`MODEL_GOLD`) is the exception: it is not configured yet, so it stays unverified until it is.
  - **Amended 2026-12-09:**
    - Decision 3 (models) by ADR-005.
    - Decisions 2, 4 and 7 now match the DB code that shipped in P0 task B: two DB URLs and an initdb role bootstrap.
- **Deciders:** architect, user (decisions dated 2026-12-09)

## Context

- Greenfield TypeScript project on a Windows 11 dev box, with one developer and an agent team (CLAUDE.md §7).
- **User decisions on 2026-12-09:**
  - The repo stays in `OneDrive\Desktop`; the user declined the move.
  - Target Node 24 LTS (v24.21 is installed).
  - pnpm 10.34.9 is installed with `npm i -g` (`corepack enable` needs admin).
  - yt-dlp is installed via winget and ffmpeg is present.
  - Docker Desktop is installed, but the engine is not running yet.
- **Stale model IDs.** The draft IDs in CLAUDE.md (`gemini-3-flash`, `gemini-3-pro`, fallback `gemini-2.5-flash`) are out of date. The Gemini API models page (fetched 2026-12-09) lists:
  - `gemini-3-pro-preview` as shut down
  - `gemini-2.5-flash` as deprecated (it routes to `gemini-3.5-flash-lite`)
  - `gemini-3.6-flash` and `gemini-3.8-flash` as stable, but their list price doubles on 2027-01-01.

## Decision

1. **Runtime**
   - Target Node 24 LTS, with `engines.node: ">=22"` and `.nvmrc` = `24`.
   - TypeScript strict, ESM:
     - `module`/`moduleResolution` = `NodeNext`
     - `verbatimModuleSyntax`
     - `noUncheckedIndexedAccess`
   - Run with `tsx`. Load env with `node --env-file=.env`; vitest int/live configs use `process.loadEnvFile()`. No dotenv.
   - Set `packageManager: "pnpm@10.34.9"`.
   - pnpm 10 blocks dependency build scripts, so allow-list them in `onlyBuiltDependencies`: `esbuild` now, `onnxruntime-node` when the local models land.
2. **OneDrive**
   - The repo stays where it is.
   - Pause OneDrive sync during `pnpm install`.
   - If installs fail on hardlinks or locks (EPERM/EBUSY), add `node-linker=isolated` and `package-import-method=copy` to `.npmrc`.
   - Database data lives on a named volume only, never on a bind mount of a repo path. There is one exception: the read-only `./db/init` script directory, which is read once, on first volume init (Decision 4).
3. **Models** (amended by ADR-005)
   - Pin the defaults in `src/config.ts`, and let each one be overridden through its `MODEL_*` env var.
   - `pnpm smoke` must confirm every ID with `models.list`.
   - Prices come from the paid-tier pricing page (2026-12-09) and live in `src/llm/pricing.ts` with a `priceVersion` date. Re-verify them at every gate.

   | Role | Env | Default | Fallback | $/1M in / out |
   |---|---|---|---|---|
   | Describe | `MODEL_DESCRIBE`, `MODEL_DESCRIBE_FALLBACK` | `gemini-4-neon` | `gemini-3-flash-preview` | 3.00 (all modalities) / 15.00; fallback 0.50 (audio 1.00) / 3.00 |
   | Agent | `MODEL_AGENT` | `gemini-4-neon` | plain hybrid search (§5.4); the ADR-005 latency ladder | 3.00 / 15.00 |
   | Judge + qrel pre-labels | `MODEL_JUDGE` | `gemini-4-neon` | `gemini-4-carbon` if judge-human agreement < 0.85 | 3.00 / 15.00 |
   | Gold-description pre-labels (P2) | `MODEL_GOLD` | `gemini-4-carbon` | none (escalate) | 4.00 / 20.00 |
   | Query rewrite | `MODEL_REWRITE` | `gemini-3.1-flash-lite` | `gemini-3.5-flash-lite` | 0.25 / 1.50 |
   | Embeddings | `MODEL_EMBED`, `EMBED_DIMS=768` | `gemini-embedding-001` | `Xenova/bge-base-en-v1.5` (local) | verify in P0 |

   - The original defaults were `gemini-3-flash-preview` for describe and agent, and `gemini-3.1-pro-preview` for the judge and pre-labels. ADR-005 replaced them on 2026-12-09.
   - **Verified 2026-12-09** (`pnpm smoke`, live): `models.list` contains every configured ID: `gemini-4-neon`, `gemini-3-flash-preview`, `gemini-3.1-flash-lite` and `gemini-embedding-001`.
     - The neon generate call succeeded, cost about $0.0013, took about 2.2s, and was logged to Postgres `llm_calls`.
     - `gemini-4-carbon` is verified when `MODEL_GOLD` lands and smoke runs again.
   - **Gemini API version is pinned to `v1beta`** through the `GEMINI_API_VERSION` constant in `src/llm/client.ts`.
     - Why: the SDK defaults to `v1`, which does not serve preview models. There, `models.list` returned 29 models instead of 68, and `models.get` on preview IDs returned 404, which hid the describe fallback `gemini-3-flash-preview`.
     - Vertex keeps the SDK default.
     - Risk: `v1beta` is a beta surface. Request or response shapes can change without a deprecation window.
     - Mitigation: the lockfile pins the SDK version, and `pnpm smoke` plus `LIVE=1 pnpm test:live` catch breakage. Re-check at every gate whether `v1` now serves every configured ID. If it does, drop the pin, which takes an ADR note.
   - **Prices still unverified.** These are P1 follow-ups for ingest-describe, which owns `src/llm/pricing.ts`:
     - `gemini-embedding-001`: assumed $0.15 per 1M tokens.
     - The `gemini-3.1-pro-preview` long-prompt tier: assumed 2×. That model is no longer a default, so this only matters for an env override.

4. **DB** (amended 2026-12-09 to match the shipped code)
   - Image: `pgvector/pgvector:0.8.1-pg17`, pinned by `@sha256` digest (pgvector ≥ 0.8).
   - Bind to `127.0.0.1:${PG_PORT:-5433}→5432`. Data lives on the named volume `pgdata` (Compose names it `searchable-videos_pgdata`). The container has a `pg_isready` healthcheck.
   - **Bootstrap: an initdb script.**
     - `db/init/00-roles.sh` is mounted read-only at `/docker-entrypoint-initdb.d`. The postgres image runs it as the superuser, on the first init of an empty volume only.
     - It creates `app_owner` and `app_user`, the `vector` and `pgcrypto` extensions, and the database and schema grants (ADR-002 Decision C).
     - Compose passes the passwords in as `APP_OWNER_PASSWORD` and `APP_USER_PASSWORD`. The script binds them as psql variables (`:'owner_pw'`), so they are never spliced into SQL text.
   - **Two URLs.** There is no superuser URL anywhere in the app. Only Compose sees `POSTGRES_PASSWORD`.
     - `DATABASE_URL`: `app_user`. Used at runtime and by the smoke ledger.
     - `DATABASE_URL_OWNER`: `app_owner`. Used by `pnpm db:migrate` (node-pg-migrate) and `pnpm db:codegen`.
   - `pnpm db:migrate` only runs migrations, as `app_owner`. It bootstraps nothing.
   - **Changing roles.** This covers a new role, a role attribute or a password.
     - A migration cannot do it: migrations run as `app_owner`, which is NOSUPERUSER and has no CREATEROLE. Grants on tables that `app_owner` owns are ordinary migrations.
     - **In dev:** edit `00-roles.sh`, then run `docker compose down -v`, `pnpm db:up` and `pnpm db:migrate`. This deletes all data.
     - **Where data must survive:** run an idempotent SQL script as the superuser through `docker compose exec db psql -U postgres`. The P8 runbook records it.
     - Changing `APP_*_PASSWORD` in `.env` after the first init has no effect on the roles. The passwords must match the ones in the two URLs; a mismatch fails at connect time, which is a safe failure.
   - `kysely-codegen` writes `src/db/types.ts`, which is committed.
5. **Lint bans** (typescript-eslint flat config):
   - `no-restricted-imports`: no `@google/genai` outside `src/llm/**`, and no `pg` or `pg-pool` outside `src/db/**`.
   - `no-restricted-syntax`: no `.query(` on `pool`/`client` identifiers outside `src/db/**`.
   - A unit test lints fixture strings to prove that each ban fires.
6. **`pnpm check`** runs `tsc --noEmit`, then `eslint .`, then `vitest run --project unit`. It needs no `.env`, network or DB.
   - Vitest projects: `unit`, `int`, `live`.
   - Live tests use `skipIf(process.env.LIVE !== '1')`.
   - Amended at the P0 gate: only the `test:live` script sets `LIVE=1`, and it does so through `cross-env` so it works on Windows. No other script sets env inline.
7. **`.env.example` keys** (amended 2026-12-09):
   - Node: `NODE_ENV`, `LOG_LEVEL`
   - Gemini/Vertex: `GEMINI_API_KEY`, `GOOGLE_GENAI_USE_VERTEXAI`, `GOOGLE_CLOUD_PROJECT`, `GOOGLE_CLOUD_LOCATION`
   - Models: `MODEL_DESCRIBE`, `MODEL_DESCRIBE_FALLBACK`, `MODEL_AGENT`, `MODEL_JUDGE`, `MODEL_GOLD` (ADR-005), `MODEL_REWRITE`, `MODEL_EMBED`, `EMBED_DIMS`
   - Postgres: `POSTGRES_PASSWORD`, `APP_OWNER_PASSWORD`, `APP_USER_PASSWORD`, `PG_PORT`, `DATABASE_URL`, `DATABASE_URL_OWNER`
   - Budgets: `BUDGET_RUN_USD`, `BUDGET_DAILY_USD`, `QUERY_HARD_CAP_USD`
8. **Ownership of paths not listed in CLAUDE.md §7:**
   - The lead owns the root config files, `src/config.ts` and `src/cli/index.ts`.
   - `src/cli/<cmd>.ts` and `test/{unit,int,live}/<domain>/` belong to the owner of that domain.
9. **Everything else** follows CLAUDE.md §2: Fastify 5, Vite + React, pino, commander, p-limit, p-retry, execa, lru-cache, vitest and prettier.

## Consequences

- **Preview models can disappear at short notice** (`gemini-3-pro-preview` already has).
  - IDs are overridable through env.
  - Changing the describe model changes the describe cache key (rule 2), so a dry run is required first.
  - The ledger's `model_version` column records silent re-routing.
- **Cost** (superseded by ADR-005): at 2027 prices, `gemini-3.6-flash` and `gemini-3.8-flash` ($1.50 / $7.50) would put a 240s video at about $0.06. That missed the old P2 gate of ≤ $0.03. It fits the new gate of ≤ $0.15, so `gemini-3.8-flash` is now a stable-label fallback candidate (ADR-005 Fallback plan).
- **Two DB URLs plus an initdb bootstrap** keep the superuser out of app config entirely, and keep `app_user` from owning anything. The price is that the bootstrap runs once per volume, so role changes need a volume reset in dev or a superuser script (Decision 4).
- **OneDrive** may still lock files during install or codegen. If `pnpm check` turns flaky because of locks, escalate to the user and revisit the move.
  - The read-only `db/init` mount must be readable on first init. Keep the folder "Always keep on this device" in OneDrive, because a cloud-only placeholder would break the bootstrap.
  - `.gitattributes` forces LF, so the `#!/bin/sh` script is safe from CRLF.

## Alternatives

- **Move the repo to `C:\dev`.** Recommended, but the user declined.
- **dotenv.** Rejected: Node's `--env-file` and `process.loadEnvFile` are built in.
- **Prisma or Drizzle.** Rejected: Kysely plus plain SQL migrations keep direct control over RLS, HNSW and generated columns.
- **Node bootstrap inside `pnpm db:migrate`, run as a superuser `DATABASE_ADMIN_URL`.** This was the original decision. The initdb script that shipped replaced it on 2026-12-09.
  - The initdb route keeps every superuser credential out of the app env.
  - The original objections to it no longer hold:
    - The mount is read-only, holds no data and is read once.
    - The passwords arrive as Compose env vars bound as psql variables.
  - What we give up is re-runnability (Decision 4). If that starts to hurt, make `00-roles.sh` idempotent and add a `docker compose exec` wrapper script. Do not bring back an admin URL.
- **`gemini-3.8-flash` as the describe default.** Rejected on cost against the old $0.03 gate. ADR-005 then chose `gemini-4-neon`, and 3.8-flash remains a fallback candidate.
