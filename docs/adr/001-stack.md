# ADR-001: Stack and toolchain

- **Status:** Accepted (2026-12-09). The model IDs in Decision 3 stay provisional until the P0 smoke call confirms them with `models.list`.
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
   - Docker gets named volumes only, never bind mounts of repo paths.
3. **Models**
   - Pin the defaults in `src/config.ts`, and let each one be overridden through its `MODEL_*` env var.
   - `pnpm smoke` must confirm every ID with `models.list`.
   - Prices come from the paid-tier pricing page (2026-12-09) and live in `src/llm/pricing.ts` with a `priceVersion` date. Re-verify them in P0.

   | Role | Env | Default | Fallback | $/1M in / out |
   |---|---|---|---|---|
   | Describe + agent | `MODEL_DESCRIBE`, `MODEL_AGENT` | `gemini-3-flash-preview` | `gemini-3.5-flash-lite` | 0.50 (audio 1.00) / 3.00; fallback 0.30 / 2.50 |
   | Judge + gold/qrel pre-labels | `MODEL_JUDGE` | `gemini-3.1-pro-preview` | none (escalate) | 2.00 / 12.00 (≤200k prompt) |
   | Query rewrite | `MODEL_REWRITE` | `gemini-3.1-flash-lite` | `gemini-3.5-flash-lite` | 0.25 / 1.50 |
   | Embeddings | `MODEL_EMBED`, `EMBED_DIMS=768` | `gemini-embedding-001` | `Xenova/bge-base-en-v1.5` (local) | verify in P0 |

4. **DB**
   - Image: `pgvector/pgvector:pg17`, pinned by `@sha256` digest, with pgvector ≥ 0.8.
   - Bind to `127.0.0.1:5433→5432`. Use the named volume `sv_pgdata` and a `pg_isready` healthcheck.
   - Three URLs:
     - `DATABASE_ADMIN_URL`: the `postgres` superuser, used only for bootstrap
     - `DATABASE_OWNER_URL`: `app_owner`, used for migrations
     - `DATABASE_URL`: `app_user`, used at runtime
   - `pnpm db:migrate` first runs an idempotent bootstrap (roles and the `vector` extension; see ADR-002), then node-pg-migrate as `app_owner`.
   - `kysely-codegen` writes `src/db/types.ts`, which is committed.
5. **Lint bans** (typescript-eslint flat config):
   - `no-restricted-imports`: no `@google/genai` outside `src/llm/**`, and no `pg` or `pg-pool` outside `src/db/**`.
   - `no-restricted-syntax`: no `.query(` on `pool`/`client` identifiers outside `src/db/**`.
   - A unit test lints fixture strings to prove that each ban fires.
6. **`pnpm check`** runs `tsc --noEmit`, then `eslint .`, then `vitest run --project unit`. It needs no `.env`, network or DB.
   - Vitest projects: `unit`, `int`, `live`.
   - Live tests use `skipIf(process.env.LIVE !== '1')`, so package scripts never set env inline.
7. **`.env.example` keys:**
   - Gemini/Vertex: `GEMINI_API_KEY`, `GOOGLE_GENAI_USE_VERTEXAI`, `GOOGLE_CLOUD_PROJECT`, `GOOGLE_CLOUD_LOCATION`
   - DB: `POSTGRES_PASSWORD`, `DATABASE_ADMIN_URL`, `DATABASE_OWNER_URL`, `DATABASE_URL`
   - Models: `MODEL_DESCRIBE`, `MODEL_AGENT`, `MODEL_JUDGE`, `MODEL_REWRITE`, `MODEL_EMBED`, `EMBED_DIMS`
   - Budgets: `BUDGET_RUN_USD`, `BUDGET_DAILY_USD`, `QUERY_HARD_CAP_USD`
   - Logging: `LOG_LEVEL`
8. **Ownership of paths not listed in CLAUDE.md §7:**
   - The lead owns the root config files, `src/config.ts` and `src/cli/index.ts`.
   - `src/cli/<cmd>.ts` and `test/{unit,int,live}/<domain>/` belong to the owner of that domain.
9. **Everything else** follows CLAUDE.md §2: Fastify 5, Vite + React, pino, commander, p-limit, p-retry, execa, lru-cache, vitest and prettier.

## Consequences

- **Preview models can disappear at short notice** (`gemini-3-pro-preview` already has).
  - IDs are overridable through env.
  - Changing the describe model changes the describe cache key (rule 2), so a dry run is required first.
  - The ledger's `model_version` column records silent re-routing.
- **Cost:** the 2027 prices for `gemini-3.6-flash` and `gemini-3.8-flash` ($1.50 / $7.50) would put a 240s video at about $0.06, which misses the P2 gate of ≤ $0.03. That is why they are not the defaults. They stay as quality fallbacks if P2 accuracy fails.
- **Three DB URLs** add config surface, but they keep the superuser out of runtime and keep `app_user` from owning anything.
- **OneDrive** may still lock files during install or codegen. If `pnpm check` turns flaky because of locks, escalate to the user and revisit the move.

## Alternatives

- **Move the repo to `C:\dev`.** Recommended, but the user declined.
- **dotenv.** Rejected: Node's `--env-file` and `process.loadEnvFile` are built in.
- **Prisma or Drizzle.** Rejected: Kysely plus plain SQL migrations keep direct control over RLS, HNSW and generated columns.
- **Bootstrap through a `docker-entrypoint-initdb.d` bind mount.** Rejected: it would bind-mount a OneDrive path and need env-dependent passwords. A Node bootstrap is idempotent and works the same on every platform.
- **`gemini-3.8-flash` as the describe default.** Rejected on cost (see Consequences).
