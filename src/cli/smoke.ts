/**
 * P0 smoke: confirm configured model IDs exist (models.list), make one tiny
 * generateContent call with the describe model, and log it to llm_calls.
 * Run with: pnpm smoke  (needs GEMINI_API_KEY or Vertex ADC in .env).
 */
import { randomUUID } from 'node:crypto';
import { config } from '../config.js';
import { createGeminiClient } from '../llm/client.js';
import { createLlmContext, generate } from '../llm/generate.js';
import { InMemoryLedger } from '../llm/ledger.js';
import { redactSecrets } from '../llm/logger.js';
import { verifyModels } from '../llm/models.js';
import type { LlmLedger } from '../schemas/llmCall.js';

interface LedgerHandle {
  ledger: LlmLedger;
  kind: 'pg' | 'memory';
  close: () => Promise<void>;
}

/** Use the Pg ledger when src/db exports it and DATABASE_URL is set. */
async function openLedger(databaseUrl: string | undefined): Promise<LedgerHandle> {
  const memory = (): LedgerHandle => ({
    ledger: new InMemoryLedger(),
    kind: 'memory',
    close: () => Promise.resolve(),
  });
  if (!databaseUrl) {
    console.warn('WARNING: DATABASE_URL is not set. Using an in-memory ledger.');
    console.warn(
      '         The P0 gate needs the call recorded in Postgres llm_calls: set DATABASE_URL, then pnpm db:up and db:migrate.',
    );
    return memory();
  }
  try {
    // Dynamic on purpose: smoke must not hard-depend on src/db.
    const specifier = '../db/index.js';
    const mod = (await import(specifier)) as {
      createPgLedger?: () => LlmLedger;
      closeDatabase?: () => Promise<void>;
    };
    if (typeof mod.createPgLedger !== 'function') {
      throw new Error('src/db does not export createPgLedger');
    }
    return {
      ledger: mod.createPgLedger(),
      kind: 'pg',
      close: async () => {
        await mod.closeDatabase?.();
      },
    };
  } catch (err) {
    console.warn(
      `WARNING: could not load the Pg ledger (${redactSecrets(err instanceof Error ? err.message : String(err))}).`,
    );
    console.warn('         Falling back to an in-memory ledger. The P0 gate needs the DB ledger.');
    return memory();
  }
}

async function main(): Promise<number> {
  const env = config();
  const client = createGeminiClient(env);
  console.log(`backend: ${client.backend}`);

  const wanted: Array<[string, string]> = [
    ['MODEL_DESCRIBE', env.MODEL_DESCRIBE],
    ['MODEL_DESCRIBE_FALLBACK', env.MODEL_DESCRIBE_FALLBACK],
    ['MODEL_AGENT', env.MODEL_AGENT],
    ['MODEL_JUDGE', env.MODEL_JUDGE],
    ['MODEL_GOLD', env.MODEL_GOLD],
    ['MODEL_REWRITE', env.MODEL_REWRITE],
    ['MODEL_EMBED', env.MODEL_EMBED],
  ];
  const { listedCount, results } = await verifyModels(
    client,
    wanted.map(([, id]) => id),
    AbortSignal.timeout(60_000),
  );
  console.log(`models.list returned ${listedCount} models (all pages)\n`);
  const status = new Map(results.map((r) => [r.id, r.status]));
  for (const [key, id] of wanted) {
    const s = status.get(id) ?? 'missing';
    const label = s === 'listed' ? 'OK     ' : s === 'found_by_get' ? 'OK(get)' : 'MISSING';
    console.log(`${label}  ${key.padEnd(24)} ${id}`);
  }
  if (status.get(env.MODEL_DESCRIBE) === 'missing') {
    console.error(
      `\nMODEL_DESCRIBE (${env.MODEL_DESCRIBE}) was not found by models.list or models.get; skipping the generate call.`,
    );
    return 1;
  }

  const handle = await openLedger(env.DATABASE_URL);
  try {
    const ctx = createLlmContext(env, handle.ledger, { runId: randomUUID() });
    const res = await generate(
      ctx,
      {
        model: env.MODEL_DESCRIBE,
        contents: 'Reply with exactly one word: ok',
        maxOutputTokens: 256,
        thinkingLevel: 'low',
      },
      { purpose: 'smoke', tenantId: null, subjectRef: 'p0-smoke' },
    );
    console.log(`\nsmoke call ok: ${JSON.stringify(res.text.trim())}`);
    console.log(
      `  modelVersion=${res.modelVersion ?? 'null'} in=${res.usage.inputTokens} out=${res.usage.outputTokens} think=${res.usage.thinkingTokens} cost=$${res.costUsd.toFixed(6)} latency=${res.latencyMs}ms attempts=${res.attempts}`,
    );
    console.log(
      `  ledger: ${handle.kind === 'pg' ? 'Postgres llm_calls' : 'IN-MEMORY ONLY (gate not satisfied)'}`,
    );
    return handle.kind === 'pg' ? 0 : 2;
  } finally {
    await handle.close();
  }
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
