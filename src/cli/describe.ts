/**
 * Describe the ingested videos with Gemini (docs/gates/P2.md).
 * Run with: pnpm describe [--dry-run] [--force-reprocess] [--only <keys>] [--model <id>] [--no-promote]
 * Run `pnpm ingest` first: describe refuses to start on a Files API upload that
 * expires within an hour. Needs DATABASE_URL and GEMINI_API_KEY in .env.
 */
import { randomUUID } from 'node:crypto';
import { Command } from 'commander';
import { config } from '../config.js';
import {
  MVP_TENANT_ID,
  closeDatabase,
  createPgDescriptionStore,
  createPgLedger,
  createPgVideoStore,
} from '../db/index.js';
import {
  DescribeBudgetError,
  DescribePreflightError,
  describeExitCode,
  formatDescribeSummary,
  loadDescribePrompt,
  runDescribe,
} from '../describe/index.js';
import { createLlmContext } from '../llm/generate.js';
import { redactSecrets } from '../llm/logger.js';

interface Flags {
  dryRun?: boolean;
  forceReprocess?: boolean;
  only?: string;
  model?: string;
  promote: boolean;
}

async function main(): Promise<number> {
  const flags = new Command()
    .option('--dry-run', 'count tokens and print the cost estimate; make no describe call')
    .option(
      '--force-reprocess',
      'let a new prompt version or model replace current descriptions (prints the estimate first)',
    )
    .option('--only <keys>', 'comma-separated video keys')
    .option('--model <id>', 'describe model (default MODEL_DESCRIBE)')
    .option('--no-promote', 'save the rows without touching is_current (needs --only)')
    .parse()
    .opts<Flags>();

  const env = config();
  if (!env.DATABASE_URL) throw new Error('DATABASE_URL is not set (run pnpm db:up and db:migrate)');
  const only = flags.only
    ?.split(',')
    .map((k) => k.trim())
    .filter((k) => k !== '');
  const model = flags.model ?? env.MODEL_DESCRIBE;
  const prompt = await loadDescribePrompt();
  const runId = randomUUID();
  console.log(
    `describe: model=${model} prompt=${prompt.version} run=${runId}${flags.dryRun ? ' (dry run)' : ''}`,
  );

  const controller = new AbortController();
  process.once('SIGINT', () => {
    controller.abort(new Error('interrupted'));
  });

  try {
    const llm = createLlmContext(env, createPgLedger(), { runId });
    const result = await runDescribe(
      {
        llm,
        descriptions: createPgDescriptionStore(),
        videos: createPgVideoStore(),
        prompt,
        model,
        tenantId: MVP_TENANT_ID,
        runId,
        signal: controller.signal,
      },
      {
        budgetRunUsd: env.BUDGET_RUN_USD,
        promote: flags.promote,
        ...(only ? { only } : {}),
        ...(flags.forceReprocess ? { forceReprocess: true } : {}),
        ...(flags.dryRun ? { dryRun: true } : {}),
        log: (line) => {
          console.log(line);
        },
      },
    );
    if (result.kind === 'dry-run') return result.estimate.overBudget ? 1 : 0;

    const { summary } = result;
    for (const o of summary.outcomes) {
      if (o.status === 'failed') {
        console.error(`FAILED ${o.videoKey}: ${redactSecrets(o.error ?? '')}`);
      } else if (o.status === 'needs_review') {
        const first = o.record?.checkErrors[0];
        console.warn(
          `NEEDS_REVIEW ${o.videoKey}: ${first ? `${first.code} ${first.path}: ${first.message}` : 'no detail'}`,
        );
      }
    }
    const versions = [
      ...new Set(
        summary.outcomes.flatMap((o) => (o.modelVersion === null ? [] : [o.modelVersion])),
      ),
    ];
    console.log(`model_version: ${versions.length > 0 ? versions.join(', ') : '(none)'}`);
    console.log(formatDescribeSummary(summary));
    return describeExitCode(summary);
  } finally {
    await closeDatabase();
  }
}

main().then(
  (code) => {
    process.exit(code);
  },
  (err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(redactSecrets(message));
    // Preflight and budget refusals are expected stops, not crashes.
    process.exit(
      err instanceof DescribePreflightError || err instanceof DescribeBudgetError ? 2 : 1,
    );
  },
);
