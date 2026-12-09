import { describe, expect, it } from 'vitest';
import { recordCacheHit } from '../../../src/llm/cacheHit.js';
import type { LlmLedger } from '../../../src/schemas/llmCall.js';
import { makeCtx } from './helpers.js';
import { InMemoryLedger } from '../../../src/llm/ledger.js';

describe('recordCacheHit', () => {
  it('writes one cache_hit row with 0 attempts and $0, and does not spend budget', async () => {
    const ledger = new InMemoryLedger();
    const { ctx } = makeCtx({ ledger });
    await recordCacheHit(ctx, {
      purpose: 'describe',
      model: 'gemini-4-neon',
      modelVersion: 'gemini-4-neon-001',
      promptVersion: 'describe.v1',
      schemaVersion: '1',
      requestHash: 'ab'.repeat(32),
      subjectRef: 'cd'.repeat(32),
    });
    const rows = ledger.rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.call).toMatchObject({
      purpose: 'describe',
      cacheHit: true,
      attempts: 0,
      costUsd: 0,
      status: 'ok',
      inputTokens: 0,
      requestHash: 'ab'.repeat(32),
      modelVersion: 'gemini-4-neon-001',
    });
  });

  it('never throws when the ledger write fails', async () => {
    const broken: LlmLedger = {
      record: () => Promise.reject(new Error('db down')),
      spentUsd: () => Promise.resolve(0),
    };
    const { ctx } = makeCtx({ ledger: broken });
    await expect(recordCacheHit(ctx, { purpose: 'describe', model: 'm' })).resolves.toBeUndefined();
  });
});
