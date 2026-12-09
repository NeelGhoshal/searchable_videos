import { fileURLToPath, pathToFileURL } from 'node:url';
import { runner } from 'node-pg-migrate';
import { config, requireEnv } from '../config.js';

export const MIGRATIONS_DIR = fileURLToPath(new URL('../../db/migrations', import.meta.url));

/**
 * Apply pending migrations as app_owner (DATABASE_URL_OWNER). Returns the
 * names applied by this call; an up-to-date database returns []. Roles and
 * extensions are bootstrapped by db/init/00-roles.sh on first volume init.
 */
export async function runMigrations(
  databaseUrl: string,
  log: (msg: string) => void = () => undefined,
): Promise<string[]> {
  const applied = await runner({
    databaseUrl,
    dir: MIGRATIONS_DIR,
    direction: 'up',
    migrationsTable: 'pgmigrations',
    checkOrder: true,
    // Fail fast instead of queueing behind another migrator.
    advisoryLockMode: 'fail',
    log,
    logger: { debug: () => undefined, info: log, warn: log, error: log },
  });
  return applied.map((m) => m.name);
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  const names = await runMigrations(requireEnv(config(), 'DATABASE_URL_OWNER'), console.log);
  console.log(
    names.length === 0 ? 'migrate: up to date (no-op)' : `migrate: applied ${names.join(', ')}`,
  );
}
