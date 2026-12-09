import { pathToFileURL } from 'node:url';
import { sql } from 'kysely';
import { config, requireEnv } from '../config.js';
import { createDatabase } from './client.js';
import { MVP_TENANT_ID, MVP_TENANT_NAME, MVP_TENANT_SLUG } from './constants.js';

/**
 * Idempotently create the `mvp` tenant.
 *
 * Why the owner role (DATABASE_URL_OWNER) and not app_user or a system path:
 * `tenants` is RLS-forced and app_user only has SELECT on it (ADR-002 D), so
 * the runtime role cannot create tenants at all. Provisioning a tenant is an
 * admin operation, like migrations, so it runs as app_owner. FORCE RLS applies
 * to the owner too, so the insert sets `app.tenant_id` to the new id first
 * (the same pattern 001_init documents); no RLS bypass is involved.
 * `withSystem` is not an option: it connects as app_user.
 *
 * `ON CONFLICT (id) DO NOTHING` makes a re-run a no-op. A slug already held by
 * a different id still raises a unique violation, which is the right failure.
 */
export async function seedMvpTenant(ownerUrl: string): Promise<'created' | 'exists'> {
  const owner = createDatabase(ownerUrl);
  try {
    return await owner.db.transaction().execute(async (trx) => {
      await sql`select set_config('app.tenant_id', ${MVP_TENANT_ID}, true)`.execute(trx);
      const res = await trx
        .insertInto('tenants')
        .values({ id: MVP_TENANT_ID, slug: MVP_TENANT_SLUG, name: MVP_TENANT_NAME })
        .onConflict((oc) => oc.column('id').doNothing())
        .executeTakeFirst();
      return res.numInsertedOrUpdatedRows === 0n ? 'exists' : 'created';
    });
  } finally {
    await owner.close();
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  const outcome = await seedMvpTenant(requireEnv(config(), 'DATABASE_URL_OWNER'));
  console.log(`seed: tenant ${MVP_TENANT_SLUG} (${MVP_TENANT_ID}) ${outcome}`);
}
