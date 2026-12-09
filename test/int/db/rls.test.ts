import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, withSystem, withTenant } from '../../../src/db/index.js';
import { dropTenant, ownerPool, seedTenant, userUrl } from './helpers.js';

const owner = ownerPool();
let a = '';
let b = '';

beforeAll(async () => {
  a = await seedTenant(owner, 'a');
  b = await seedTenant(owner, 'b');
});

afterAll(async () => {
  await dropTenant(owner, a);
  await dropTenant(owner, b);
  await owner.end();
  await closeDatabase();
});

describe('RLS on tenants', () => {
  it('returns 0 rows when no tenant is set (raw app_user connection)', async () => {
    const pool = new pg.Pool({ connectionString: userUrl(), max: 1 });
    try {
      const res = await pool.query('select id from tenants');
      expect(res.rowCount).toBe(0);
      // Same after the GUC has been defined and reset on this session.
      await pool.query("select set_config('app.tenant_id', '', false)");
      const again = await pool.query('select id from tenants');
      expect(again.rowCount).toBe(0);
    } finally {
      await pool.end();
    }
  });

  it('withSystem sees 0 tenant rows (fails safe)', async () => {
    const rows = await withSystem((trx) => trx.selectFrom('tenants').selectAll().execute());
    expect(rows).toHaveLength(0);
  });

  it('tenant A sees only A, tenant B sees only B', async () => {
    const seenByA = await withTenant(a, (trx) => trx.selectFrom('tenants').select('id').execute());
    const seenByB = await withTenant(b, (trx) => trx.selectFrom('tenants').select('id').execute());
    expect(seenByA.map((r) => r.id)).toEqual([a]);
    expect(seenByB.map((r) => r.id)).toEqual([b]);
  });

  it("tenant A cannot read B's row even by explicit id", async () => {
    const rows = await withTenant(a, (trx) =>
      trx.selectFrom('tenants').selectAll().where('id', '=', b).execute(),
    );
    expect(rows).toHaveLength(0);
  });

  it('does not leak the tenant between consecutive transactions on a pooled connection', async () => {
    await withTenant(a, (trx) => trx.selectFrom('tenants').select('id').execute());
    const rows = await withSystem((trx) => trx.selectFrom('tenants').select('id').execute());
    expect(rows).toHaveLength(0);
  });

  it('app_user cannot write tenants', async () => {
    await expect(
      withTenant(a, (trx) =>
        trx.updateTable('tenants').set({ name: 'hacked' }).where('id', '=', a).execute(),
      ),
    ).rejects.toThrow(/permission denied/);
    await expect(
      withTenant(a, (trx) => sql`delete from tenants where id = ${a}`.execute(trx)),
    ).rejects.toThrow(/permission denied/);
  });

  it('enforces ENABLE + FORCE RLS on tenants', async () => {
    const res = await owner.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      "select relrowsecurity, relforcerowsecurity from pg_class where relname = 'tenants'",
    );
    expect(res.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
  });
});

describe('roles', () => {
  it('app_owner and app_user are not superuser and do not bypass RLS; app_user owns nothing', async () => {
    const roles = await owner.query<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean }>(
      "select rolname, rolsuper, rolbypassrls from pg_roles where rolname in ('app_owner','app_user') order by rolname",
    );
    expect(roles.rows).toEqual([
      { rolname: 'app_owner', rolsuper: false, rolbypassrls: false },
      { rolname: 'app_user', rolsuper: false, rolbypassrls: false },
    ]);
    const owned = await owner.query(
      "select 1 from pg_class c join pg_roles r on r.oid = c.relowner where r.rolname = 'app_user' and c.relnamespace = 'public'::regnamespace",
    );
    expect(owned.rowCount).toBe(0);
  });
});
