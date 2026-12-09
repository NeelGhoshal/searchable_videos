import { describe, expect, it, vi } from 'vitest';
import { InMemoryLedger } from '../../../src/llm/ledger.js';
import type { LlmCallInsert, LlmLedger } from '../../../src/schemas/llmCall.js';
import { openLiveLedger, type DbModule } from '../../live/ledger.js';

const call = (): LlmCallInsert => ({
  runId: null,
  tenantId: null,
  backend: 'gemini_api',
  purpose: 'smoke',
  model: 'gemini-4-neon',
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
});

function fakeDb(pg: LlmLedger = new InMemoryLedger()): { db: DbModule; close: () => number } {
  let closed = 0;
  return {
    db: {
      createPgLedger: () => pg,
      closeDatabase: () => {
        closed++;
        return Promise.resolve();
      },
    },
    close: () => closed,
  };
}

describe('openLiveLedger', () => {
  it('uses the Pg ledger when DATABASE_URL is present, and mirrors rows for assertions', async () => {
    const pg = new InMemoryLedger(); // stands in for createPgLedger()
    const { db, close } = fakeDb(pg);
    const loadDb = vi.fn(() => Promise.resolve(db));
    const warn = vi.fn();
    const live = await openLiveLedger({ databaseUrl: 'postgres://x', loadDb, warn });

    expect(live.kind).toBe('pg');
    expect(loadDb).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();

    await live.ledger.record(call());
    expect(pg.rows).toHaveLength(1); // reached "Postgres"
    expect(live.memory.rows).toHaveLength(1); // and the mirror

    // the budget guard reads the Pg ledger
    expect(await live.ledger.spentUsd({ since: new Date(0), runId: null })).toBe(0.5);

    await live.close();
    expect(close()).toBe(1);
  });

  it('a Pg write failure propagates and is not hidden by the mirror', async () => {
    const broken: LlmLedger = {
      record: () => Promise.reject(new Error('db down')),
      spentUsd: () => Promise.resolve(0),
    };
    const live = await openLiveLedger({
      databaseUrl: 'postgres://x',
      loadDb: () => Promise.resolve(fakeDb(broken).db),
    });
    await expect(live.ledger.record(call())).rejects.toThrow('db down');
    expect(live.memory.rows).toHaveLength(0);
  });

  it('with DATABASE_URL set, a src/db that fails to load is an error, not a silent fallback', async () => {
    await expect(
      openLiveLedger({
        databaseUrl: 'postgres://x',
        loadDb: () => Promise.reject(new Error('no db')),
      }),
    ).rejects.toThrow('no db');
  });

  it('falls back to memory without DATABASE_URL, with a loud warning and no DB import', async () => {
    const loadDb = vi.fn(() => Promise.resolve(fakeDb().db));
    const warn = vi.fn();
    for (const databaseUrl of [undefined, '']) {
      const live = await openLiveLedger({ databaseUrl, loadDb, warn });
      expect(live.kind).toBe('memory');
      expect(live.ledger).toBe(live.memory);
      await live.close();
    }
    expect(loadDb).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(2);
    expect(String(warn.mock.calls[0]?.[0])).toMatch(/WARNING.*NOT recorded in llm_calls/);
  });
});
