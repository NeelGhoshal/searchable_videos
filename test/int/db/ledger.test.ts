import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, createPgLedger, withSystem } from '../../../src/db/index.js';
import type { LlmCallInsert } from '../../../src/schemas/llmCall.js';
import { dropTenant, ownerPool, seedTenant } from './helpers.js';

const owner = ownerPool();
const runId = randomUUID();
let tenant = '';

function call(over: Partial<LlmCallInsert>): LlmCallInsert {
  return {
    runId,
    tenantId: null,
    backend: 'gemini_api',
    purpose: 'smoke',
    model: 'test-model',
    modelVersion: 'test-model-001',
    promptVersion: null,
    schemaVersion: null,
    requestHash: null,
    subjectRef: null,
    inputTokens: 100,
    inputAudioTokens: 0,
    outputTokens: 20,
    thinkingTokens: 5,
    cachedTokens: 0,
    costUsd: 0.001234,
    priceVersion: 'test',
    latencyMs: 250,
    attempts: 1,
    cacheHit: false,
    status: 'ok',
    finishReason: 'STOP',
    errorCode: null,
    error: null,
    ...over,
  };
}

beforeAll(async () => {
  tenant = await seedTenant(owner, 'ledger');
});

afterAll(async () => {
  await owner.query('delete from llm_calls where run_id = $1', [runId]);
  await dropTenant(owner, tenant);
  await owner.end();
  await closeDatabase();
});

describe('createPgLedger', () => {
  const ledger = createPgLedger();

  it('round-trips records and sums spend by run and by time', async () => {
    const since = new Date(Date.now() - 60_000);
    await ledger.record(call({}));
    await ledger.record(call({ tenantId: tenant, costUsd: 0.002 }));
    await ledger.record(
      call({ cacheHit: true, attempts: 0, costUsd: 0, inputTokens: 0, outputTokens: 0 }),
    );

    expect(await ledger.spentUsd({ since, runId })).toBeCloseTo(0.003234, 6);
    expect(await ledger.spentUsd({ since, runId: randomUUID() })).toBe(0);
    expect(await ledger.spentUsd({ since: new Date(Date.now() + 60_000), runId })).toBe(0);
    // Daily budget view (all runs) includes at least this run's spend.
    expect(await ledger.spentUsd({ since, runId: null })).toBeGreaterThanOrEqual(0.003234);

    const rows = await withSystem((trx) =>
      trx
        .selectFrom('llm_calls')
        .selectAll()
        .where('run_id', '=', runId)
        .orderBy('id')
        .execute(),
    );
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({
      tenant_id: null,
      backend: 'gemini_api',
      purpose: 'smoke',
      model_version: 'test-model-001',
      input_tokens: 100,
      thinking_tokens: 5,
      cost_usd: '0.001234',
      attempts: 1,
      status: 'ok',
    });
    expect(rows[1]?.tenant_id).toBe(tenant);
    expect(rows[2]?.cache_hit).toBe(true);
  });

  it('rejects invalid input without writing', async () => {
    await expect(ledger.record(call({ inputTokens: -1 }))).rejects.toThrow();
    await expect(ledger.record(call({ cacheHit: true, attempts: 2 }))).rejects.toThrow();
  });

  it('the DB enforces the cache-hit and enum checks independently of zod', async () => {
    await expect(
      withSystem((trx) =>
        sql`insert into llm_calls (backend, purpose, model, status, cache_hit, attempts)
            values ('gemini_api', 'smoke', 'm', 'ok', true, 1)`.execute(trx),
      ),
    ).rejects.toThrow(/llm_calls_cache_hit_free/);
    await expect(
      withSystem((trx) =>
        sql`insert into llm_calls (backend, purpose, model, status)
            values ('bogus', 'smoke', 'm', 'ok')`.execute(trx),
      ),
    ).rejects.toThrow(/check constraint/);
  });

  it('app_user cannot UPDATE or DELETE llm_calls', async () => {
    await expect(
      withSystem((trx) =>
        trx.updateTable('llm_calls').set({ cost_usd: 0 }).where('run_id', '=', runId).execute(),
      ),
    ).rejects.toThrow(/permission denied/);
    await expect(
      withSystem((trx) => trx.deleteFrom('llm_calls').where('run_id', '=', runId).execute()),
    ).rejects.toThrow(/permission denied/);
    await expect(
      withSystem((trx) => sql`truncate llm_calls`.execute(trx)),
    ).rejects.toThrow(/permission denied/);
  });
});
