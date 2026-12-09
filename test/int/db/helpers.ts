import { randomUUID } from 'node:crypto';
import pg from 'pg';

// vitest does not load .env; ADR-001 §1 says int configs use process.loadEnvFile().
try {
  process.loadEnvFile('.env');
} catch {
  // Env may already be provided by the shell/CI.
}

export function ownerUrl(): string {
  const url = process.env['DATABASE_URL_OWNER'];
  if (!url) throw new Error('DATABASE_URL_OWNER is not set (run `pnpm db:up`, see .env.example)');
  return url;
}

export function userUrl(): string {
  const url = process.env['DATABASE_URL'];
  if (!url) throw new Error('DATABASE_URL is not set (see .env.example)');
  return url;
}

/** Raw app_owner pool for seeding and cleanup. FORCE RLS applies to it too. */
export function ownerPool(): pg.Pool {
  return new pg.Pool({ connectionString: ownerUrl(), max: 2 });
}

/** Insert a tenant as app_owner, setting app.tenant_id to the new id (WITH CHECK). */
export async function seedTenant(owner: pg.Pool, label: string): Promise<string> {
  const id = randomUUID();
  const client = await owner.connect();
  try {
    await client.query('BEGIN');
    await client.query("select set_config('app.tenant_id', $1, true)", [id]);
    await client.query('insert into tenants (id, slug, name) values ($1, $2, $3)', [
      id,
      `test-${label}-${id}`,
      `Test ${label}`,
    ]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  return id;
}

/** Remove a seeded tenant and any ledger rows that reference it. */
export async function dropTenant(owner: pg.Pool, id: string): Promise<void> {
  await owner.query('delete from llm_calls where tenant_id = $1', [id]);
  const client = await owner.connect();
  try {
    await client.query('BEGIN');
    await client.query("select set_config('app.tenant_id', $1, true)", [id]);
    await client.query('delete from video_aspects where tenant_id = $1', [id]);
    await client.query('delete from video_descriptions where tenant_id = $1', [id]);
    await client.query('delete from videos where tenant_id = $1', [id]);
    await client.query('delete from tenants where id = $1', [id]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/** Run `fn` on a raw app_owner client in a transaction scoped to `tenantId` (FORCE RLS applies). */
export async function ownerTx<T>(
  owner: pg.Pool,
  tenantId: string,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await owner.connect();
  try {
    await client.query('BEGIN');
    await client.query("select set_config('app.tenant_id', $1, true)", [tenantId]);
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
