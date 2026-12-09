import { describe, expect, it } from 'vitest';
import { runMigrations } from '../../../src/db/migrate.js';
import { ownerPool, ownerUrl } from './helpers.js';

describe('migrations', () => {
  it('are idempotent: a second run is a no-op', async () => {
    await runMigrations(ownerUrl()); // may apply 001 on a fresh DB, or be a no-op
    expect(await runMigrations(ownerUrl())).toEqual([]);
  });

  it('001_init created the P0 tables and is recorded first', async () => {
    const owner = ownerPool();
    try {
      const res = await owner.query<{ tablename: string }>(
        "select tablename from pg_tables where schemaname = 'public' and tablename <> 'pgmigrations' order by 1",
      );
      expect(res.rows.map((r) => r.tablename)).toEqual(
        expect.arrayContaining(['llm_calls', 'tenants']),
      );
      const applied = await owner.query<{ name: string }>('select name from pgmigrations order by id');
      expect(applied.rows[0]?.name).toBe('001_init');
    } finally {
      await owner.end();
    }
  });
});
