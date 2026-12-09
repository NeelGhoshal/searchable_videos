/**
 * Gold files.
 *   pnpm eval:gold --validate [--gold-dir <dir>] [--require-all]
 * Parses eval/gold/<key>.json as VideoDescription v1 and runs the frozen
 * semantic checks S1–S6. Exit 1 on any invalid file (or, with --require-all,
 * when a file is not yet human-verified). No network and no DB.
 * The metrics mode (MODEL_DESCRIBE vs MODEL_DESCRIBE_FALLBACK) arrives in T6.
 */
import { resolve } from 'node:path';
import { Command } from 'commander';
import { validateGoldDir } from '../eval/gold.js';

interface Options {
  validate?: boolean;
  requireAll?: boolean;
  goldDir: string;
}

async function validate(opts: Options): Promise<number> {
  const result = await validateGoldDir(resolve(opts.goldDir));
  for (const e of result.errors) console.error(`ERROR ${e}`);
  for (const f of result.files) {
    console.log(`${f.status.padEnd(10)} ${f.videoKey}`);
    for (const e of f.errors) console.error(`  ERROR ${e}`);
    for (const w of f.warnings) console.warn(`  WARN  ${w}`);
  }
  const verified = result.files.filter((f) => f.status === 'verified').length;
  console.log(`gold: ${verified}/${result.files.length} verified, ok=${result.ok}`);
  if (!result.ok) return 1;
  if (opts.requireAll === true && !result.complete) {
    console.error('--require-all: not every gold file is verified');
    return 1;
  }
  return 0;
}

async function main(): Promise<number> {
  const opts = new Command()
    .option('--validate', 'validate the gold files')
    .option('--require-all', 'with --validate, fail unless all 5 are human-verified')
    .option('--gold-dir <dir>', 'gold directory', 'eval/gold')
    .parse()
    .opts<Options>();
  if (opts.validate !== true) {
    console.error('Only --validate is implemented. The metrics mode arrives in P2 T6.');
    return 2;
  }
  return validate(opts);
}

main().then(
  (code) => {
    process.exit(code);
  },
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  },
);
