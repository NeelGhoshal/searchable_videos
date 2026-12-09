import { describe, expect, it } from 'vitest';
import { InMemoryLedger } from '../../../src/llm/ledger.js';
import type { LlmCallInsert } from '../../../src/schemas/llmCall.js';

const valid: LlmCallInsert = {
  runId: null,
  tenantId: null,
  backend: 'gemini_api',
  purpose: 'smoke',
  model: 'm',
  modelVersion: null,
  promptVersion: null,
  schemaVersion: null,
  requestHash: null,
  subjectRef: null,
  inputTokens: 1,
  inputAudioTokens: 0,
  outputTokens: 1,
  thinkingTokens: 0,
  cachedTokens: 0,
  costUsd: 0.5,
  priceVersion: null,
  latencyMs: 1,
  attempts: 1,
  cacheHit: false,
  status: 'ok',
  finishReason: null,
  errorCode: null,
  error: null,
};

describe('InMemoryLedger', () => {
  it('validates rows against the LlmCallInsert contract', async () => {
    const ledger = new InMemoryLedger();
    await expect(ledger.record({ ...valid, cacheHit: true, attempts: 1 })).rejects.toThrow();
    await expect(ledger.record({ ...valid, costUsd: -1 })).rejects.toThrow();
    expect(ledger.rows).toHaveLength(0);
  });

  it('sums by since and runId', async () => {
    const t0 = new Date('2026-12-09T10:00:00Z');
    let now = t0;
    const ledger = new InMemoryLedger(() => now);
    const run = '11111111-1111-4111-8111-111111111111';
    await ledger.record({ ...valid, runId: run });
    now = new Date('2026-12-10T10:00:00Z');
    await ledger.record(valid);
    expect(await ledger.spentUsd({ since: new Date(0), runId: null })).toBeCloseTo(1);
    expect(await ledger.spentUsd({ since: new Date(0), runId: run })).toBeCloseTo(0.5);
    expect(
      await ledger.spentUsd({ since: new Date('2026-12-10T00:00:00Z'), runId: null }),
    ).toBeCloseTo(0.5);
  });
});
