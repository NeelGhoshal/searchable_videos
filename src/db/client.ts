import pg from 'pg';
import { Kysely, PostgresDialect, sql, type Transaction } from 'kysely';
import { z } from 'zod';
import { config, requireEnv } from '../config.js';
import type { DB } from './types.js';

/** A Kysely transaction handle. The only way callers touch the database. */
export type Tx = Transaction<DB>;

export interface Database {
  db: Kysely<DB>;
  pool: pg.Pool;
  /** Ends the pool. Safe to call once. */
  close(): Promise<void>;
}

/** Pool factory. Lazy: no connection is opened until the first query. */
export function createDatabase(connectionString: string): Database {
  const pool = new pg.Pool({ connectionString, max: 10 });
  // An idle client dying must not crash the process; the next checkout reconnects.
  pool.on('error', () => undefined);
  const db = new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
  return {
    db,
    pool,
    close: async () => {
      await db.destroy();
    },
  };
}

let shared: Database | undefined;

/** Process-wide runtime database, connecting as app_user (DATABASE_URL). */
export function database(): Database {
  shared ??= createDatabase(requireEnv(config(), 'DATABASE_URL'));
  return shared;
}

export async function closeDatabase(): Promise<void> {
  const current = shared;
  shared = undefined;
  await current?.close();
}

const TenantId = z.uuid();

/**
 * Run `fn` in a transaction scoped to one tenant (CLAUDE.md §1.4, §5.2).
 * `app.tenant_id` is set transaction-locally, so it cannot leak across
 * pooled connections. RLS does the filtering; there is no WHERE tenant_id
 * convention to forget.
 */
export async function withTenant<T>(tenantId: string, fn: (trx: Tx) => Promise<T>): Promise<T> {
  const id = TenantId.parse(tenantId);
  return database()
    .db.transaction()
    .execute(async (trx) => {
      await sql`select set_config('app.tenant_id', ${id}, true)`.execute(trx);
      return fn(trx);
    });
}

/**
 * Run `fn` in a transaction with NO tenant set. For system tables only
 * (llm_calls, later embedding_cache and eval tables; ADR-002 Decision D).
 * Pointed at a tenant table it sees zero rows, so a mistake fails safe.
 */
export async function withSystem<T>(fn: (trx: Tx) => Promise<T>): Promise<T> {
  return database().db.transaction().execute(fn);
}

export type TxRunner = <T>(fn: (trx: Tx) => Promise<T>) => Promise<T>;
