import { randomUUID } from 'node:crypto';
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely';
import { describe, expect, it } from 'vitest';
import { createPgLedger, llmCallToRow, withTenant } from '../../../src/db/index.js';
import type { DB } from '../../../src/db/index.js';
import type { LlmCallInsert } from '../../../src/schemas/llmCall.js';

const call: LlmCallInsert = {
  runId: randomUUID(),
  tenantId: null,
  backend: 'gemini_api',
  purpose: 'smoke',
  model: 'm',
  modelVersion: 'm-001',
  promptVersion: null,
  schemaVersion: null,
  requestHash: 'a'.repeat(64),
  subjectRef: null,
  inputTokens: 10,
  inputAudioTokens: 0,
  outputTokens: 5,
  thinkingTokens: 0,
  cachedTokens: 0,
  costUsd: 0.0001,
  priceVersion: '2026-12-09',
  latencyMs: 120,
  attempts: 1,
  cacheHit: false,
  status: 'ok',
  finishReason: 'STOP',
  errorCode: null,
  error: null,
};

/** A Kysely that compiles SQL and records it, but never connects. */
function recordingDb() {
  const seen: { sql: string; parameters: readonly unknown[] }[] = [];
  const db = new Kysely<DB>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (d) => new PostgresIntrospector(d),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
    log: (e) => {
      seen.push({ sql: e.query.sql, parameters: e.query.parameters });
    },
  });
  return { db, seen };
}

describe('llmCallToRow', () => {
  it('maps every contract field to its snake_case column', () => {
    const row = llmCallToRow(call);
    expect(Object.keys(row)).toHaveLength(Object.keys(call).length);
    expect(row.run_id).toBe(call.runId);
    expect(row.input_audio_tokens).toBe(0);
    expect(row.cost_usd).toBe(0.0001);
    expect(row.cache_hit).toBe(false);
  });
});

describe('createPgLedger (no DB)', () => {
  it('rejects an invalid call before touching the database', async () => {
    let touched = false;
    const ledger = createPgLedger(() => {
      touched = true;
      return Promise.resolve(undefined as never);
    });
    await expect(ledger.record({ ...call, inputTokens: -1 })).rejects.toThrow();
    await expect(ledger.record({ ...call, cacheHit: true, attempts: 1 })).rejects.toThrow();
    expect(touched).toBe(false);
  });

  it('inserts into llm_calls', async () => {
    const { db, seen } = recordingDb();
    const ledger = createPgLedger((fn) => db.transaction().execute(fn));
    await ledger.record(call);
    const insert = seen.find((s) => s.sql.startsWith('insert into "llm_calls"'));
    expect(insert).toBeDefined();
  });

  it('filters spentUsd by since, and by run only when a runId is given', async () => {
    const { db, seen } = recordingDb();
    const ledger = createPgLedger((fn) => db.transaction().execute(fn));
    expect(await ledger.spentUsd({ since: new Date(0), runId: null })).toBe(0);
    await ledger.spentUsd({ since: new Date(0), runId: randomUUID() });
    const selects = seen.filter((s) => s.sql.startsWith('select'));
    expect(selects).toHaveLength(2);
    expect(selects[0]?.sql).toContain('"created_at" >=');
    expect(selects[0]?.sql).not.toContain('"run_id"');
    expect(selects[1]?.sql).toContain('"run_id" =');
  });

  it('rejects an invalid since date', async () => {
    const ledger = createPgLedger(() => Promise.reject(new Error('unreachable')));
    await expect(ledger.spentUsd({ since: new Date('nope'), runId: null })).rejects.toThrow(
      /invalid/,
    );
  });
});

describe('withTenant (no DB)', () => {
  it('rejects a non-uuid tenant id before opening a connection', async () => {
    await expect(withTenant('not-a-uuid', () => Promise.resolve(1))).rejects.toThrow();
    await expect(withTenant('', () => Promise.resolve(1))).rejects.toThrow();
  });
});
