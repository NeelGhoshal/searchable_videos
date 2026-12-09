/**
 * Gold label tooling.
 *   pnpm gold:prelabel [--only <keys>] [--dry-run] [--gold-dir <dir>] [--prompt <path>]
 * Pre-labels the 5 gold videos with MODEL_GOLD and writes
 * eval/gold/<key>.prelabel.json (skipped when the file exists). The human then
 * corrects each one into eval/gold/<key>.json (see pnpm eval:gold --validate).
 * Run `pnpm ingest` first. Needs DATABASE_URL and GEMINI_API_KEY in .env.
 */
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { Command } from 'commander';
import { config } from '../config.js';
import { MVP_TENANT_ID, closeDatabase, createPgLedger, createPgVideoStore } from '../db/index.js';
import {
  GOLD_VIDEO_KEYS,
  estimatePrelabel,
  formatPrelabelSummary,
  loadGoldPrompt,
  prelabelAll,
  recordPrelabelIndex,
  type PrelabelDeps,
} from '../eval/gold.js';
import { createLlmContext } from '../llm/generate.js';
import { redactSecrets } from '../llm/logger.js';

interface PrelabelOptions {
  only?: string;
  dryRun?: boolean;
  goldDir: string;
  prompt: string;
}

function selectKeys(only: string | undefined): string[] {
  if (only === undefined) return [...GOLD_VIDEO_KEYS];
  const keys = only
    .split(',')
    .map((k) => k.trim())
    .filter((k) => k !== '');
  const unknown = keys.filter((k) => !(GOLD_VIDEO_KEYS as readonly string[]).includes(k));
  if (unknown.length > 0) throw new Error(`not a gold video: ${unknown.join(', ')}`);
  return keys;
}

async function prelabel(opts: PrelabelOptions): Promise<number> {
  const env = config();
  if (!env.DATABASE_URL) throw new Error('DATABASE_URL is not set (run pnpm db:up and db:migrate)');
  const keys = selectKeys(opts.only);
  const prompt = await loadGoldPrompt(resolve(opts.prompt));
  const goldDir = resolve(opts.goldDir);
  const runId = randomUUID();

  const controller = new AbortController();
  process.once('SIGINT', () => {
    controller.abort(new Error('interrupted'));
  });

  try {
    const ctx = createLlmContext(env, createPgLedger(), { runId });
    const deps: PrelabelDeps = {
      ctx,
      store: createPgVideoStore(),
      tenantId: MVP_TENANT_ID,
      model: env.MODEL_GOLD,
      prompt,
      goldDir,
      runId,
      signal: controller.signal,
    };
    console.log(
      `prelabel: ${keys.length} videos, model ${env.MODEL_GOLD}, prompt ${prompt.version}, run ${runId}`,
    );

    if (opts.dryRun === true) {
      const estimates = await estimatePrelabel(deps, keys);
      for (const e of estimates) {
        console.log(
          `  ${e.videoKey}  in=${e.inputTokens}  expected $${e.expectedUsd.toFixed(4)}  upper $${e.upperUsd.toFixed(4)}`,
        );
      }
      const expected = estimates.reduce((s, e) => s + e.expectedUsd, 0);
      const upper = estimates.reduce((s, e) => s + e.upperUsd, 0);
      console.log(
        `dry-run: ${estimates.length} calls, expected $${expected.toFixed(4)}, upper bound $${upper.toFixed(4)} (BUDGET_RUN_USD $${env.BUDGET_RUN_USD})`,
      );
      return 0;
    }

    const outcomes = await prelabelAll(deps, keys);
    for (const o of outcomes) {
      const tail = o.error !== undefined ? ` ${redactSecrets(o.error)}` : '';
      console.log(`  ${o.videoKey}  ${o.status}  $${o.costUsd.toFixed(4)}${tail}`);
      for (const e of o.checkErrors) console.log(`    ${e.code} ${e.path}: ${e.message}`);
    }
    await recordPrelabelIndex(goldDir, outcomes, env.MODEL_GOLD, prompt.version);
    console.log(formatPrelabelSummary(outcomes));
    console.log('Every prelabel needs human verification before it counts as gold.');
    return outcomes.some((o) => o.status === 'failed' || o.status === 'invalid') ? 1 : 0;
  } finally {
    await closeDatabase();
  }
}

async function main(): Promise<number> {
  const program = new Command().name('gold');
  let code = 0;
  program
    .command('prelabel')
    .description('pre-label the gold videos with MODEL_GOLD')
    .option('--only <keys>', 'comma-separated gold video keys')
    .option('--dry-run', 'count tokens and print the estimate; no generate call')
    .option('--gold-dir <dir>', 'output directory', 'eval/gold')
    .option('--prompt <path>', 'prompt file', 'prompts/gold.v1.md')
    .action(async (opts: PrelabelOptions) => {
      code = await prelabel(opts);
    });
  await program.parseAsync();
  return code;
}

main().then(
  (code) => {
    process.exit(code);
  },
  (err: unknown) => {
    console.error(redactSecrets(err instanceof Error ? err.message : String(err)));
    process.exit(1);
  },
);
