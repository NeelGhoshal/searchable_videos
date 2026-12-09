import { describe, expect, it } from 'vitest';
import {
  BudgetExceededError,
  BudgetGuard,
  BudgetGuardUnavailableError,
  startOfUtcDay,
} from '../../../src/llm/budget.js';
import { InMemoryLedger } from '../../../src/llm/ledger.js';
import type { LlmCallInsert, LlmLedger } from '../../../src/schemas/llmCall.js';

const RUN = '11111111-1111-4111-8111-111111111111';
const OTHER_RUN = '22222222-2222-4222-8222-222222222222';

function row(costUsd: number, runId: string | null): LlmCallInsert {
  return {
    runId,
    tenantId: null,
    backend: 'gemini_api',
    purpose: 'describe',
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
    costUsd,
    priceVersion: 'v',
    latencyMs: 1,
    attempts: 1,
    cacheHit: false,
    status: 'ok',
    finishReason: null,
    errorCode: null,
    error: null,
  };
}

const limits = { runUsd: 2, dailyUsd: 5 };

describe('BudgetGuard', () => {
  it('allows a call that fits and refuses one that would exceed the run cap', async () => {
    const ledger = new InMemoryLedger();
    await ledger.record(row(1.9, RUN));
    const guard = new BudgetGuard(ledger, limits);
    await expect(guard.reserve(0.1, RUN)).resolves.toBeDefined(); // exactly at cap: allowed
    await expect(guard.reserve(0.2, RUN)).rejects.toMatchObject({
      name: 'BudgetExceededError',
      scope: 'run',
      code: 'budget_run',
    });
  });

  it('refuses BEFORE the call: estimate alone over the cap is refused with zero spend', async () => {
    const guard = new BudgetGuard(new InMemoryLedger(), limits);
    await expect(guard.reserve(2.01, RUN)).rejects.toBeInstanceOf(BudgetExceededError);
  });

  it('scopes the run cap to the run id', async () => {
    const ledger = new InMemoryLedger();
    await ledger.record(row(1.95, OTHER_RUN));
    const guard = new BudgetGuard(ledger, limits);
    await expect(guard.reserve(0.5, RUN)).resolves.toBeDefined();
  });

  it('enforces the daily cap across all runs, using UTC day', async () => {
    const now = new Date('2026-12-09T23:30:00Z');
    const ledger = new InMemoryLedger(() => now);
    await ledger.record(row(2, RUN));
    await ledger.record(row(2.9, OTHER_RUN));
    const guard = new BudgetGuard(ledger, { runUsd: 10, dailyUsd: 5 }, () => now);
    await expect(guard.reserve(0.2, null)).rejects.toMatchObject({
      scope: 'daily',
      code: 'budget_daily',
    });

    // After UTC midnight yesterday's spend no longer counts.
    const tomorrow = new Date('2026-12-10T00:00:01Z');
    const guard2 = new BudgetGuard(ledger, { runUsd: 10, dailyUsd: 5 }, () => tomorrow);
    await expect(guard2.reserve(0.2, null)).resolves.toBeDefined();
  });

  it('computes UTC midnight', () => {
    expect(startOfUtcDay(new Date('2026-12-09T23:59:59Z')).toISOString()).toBe(
      '2026-12-09T00:00:00.000Z',
    );
  });

  it('fails closed when the ledger throws', async () => {
    const broken: LlmLedger = {
      record: () => Promise.resolve(),
      spentUsd: () => Promise.reject(new Error('db down')),
    };
    const guard = new BudgetGuard(broken, limits);
    await expect(guard.reserve(0.0001, RUN)).rejects.toBeInstanceOf(BudgetGuardUnavailableError);
  });

  it('fails closed when the ledger returns a non-finite sum', async () => {
    const weird: LlmLedger = {
      record: () => Promise.resolve(),
      spentUsd: () => Promise.resolve(NaN),
    };
    await expect(new BudgetGuard(weird, limits).reserve(0.01, null)).rejects.toBeInstanceOf(
      BudgetGuardUnavailableError,
    );
  });

  it('counts in-flight reservations so concurrent calls cannot jointly overshoot', async () => {
    const guard = new BudgetGuard(new InMemoryLedger(), limits);
    const a = await guard.reserve(1.2, RUN);
    await expect(guard.reserve(1.2, RUN)).rejects.toBeInstanceOf(BudgetExceededError);
    a.release();
    await expect(guard.reserve(1.2, RUN)).resolves.toBeDefined();
  });

  it('settled spend counts even if the ledger write never happened', async () => {
    const guard = new BudgetGuard(new InMemoryLedger(), limits);
    const r = await guard.reserve(0.5, RUN);
    r.settle(1.9);
    await expect(guard.reserve(0.2, RUN)).rejects.toMatchObject({ scope: 'run' });
  });

  it('release is idempotent and does not double-free', async () => {
    const guard = new BudgetGuard(new InMemoryLedger(), limits);
    const a = await guard.reserve(1, RUN);
    const b = await guard.reserve(0.9, RUN);
    a.release();
    a.release();
    // b still in flight (0.9): only 1.1 headroom
    await expect(guard.reserve(1.2, RUN)).rejects.toBeInstanceOf(BudgetExceededError);
    b.release();
  });
});

describe('BudgetGuard per-query cap (QUERY_HARD_CAP_USD)', () => {
  const qLimits = { runUsd: 100, dailyUsd: 100, queryUsd: 0.03 };

  it('refuses a call whose estimate alone exceeds the query cap', async () => {
    const guard = new BudgetGuard(new InMemoryLedger(), qLimits);
    await expect(guard.reserve(0.031, RUN, 'q1')).rejects.toMatchObject({
      scope: 'query',
      code: 'budget_query',
      limitUsd: 0.03,
    });
  });

  it('sums settled spend plus in-flight across the calls of one query', async () => {
    const guard = new BudgetGuard(new InMemoryLedger(), qLimits);
    const a = await guard.reserve(0.01, RUN, 'q1');
    a.settle(0.012);
    const b = await guard.reserve(0.01, RUN, 'q1'); // 0.012 + 0.01 = 0.022 ok
    await expect(guard.reserve(0.01, RUN, 'q1')).rejects.toMatchObject({ scope: 'query' }); // in flight 0.01
    b.settle(0.009);
    await expect(guard.reserve(0.01, RUN, 'q1')).rejects.toMatchObject({ scope: 'query' }); // 0.021 + 0.01
    await expect(guard.reserve(0.009, RUN, 'q1')).resolves.toBeDefined(); // 0.021 + 0.009 = 0.030 exactly
  });

  it('does not let one query consume another query’s cap', async () => {
    const guard = new BudgetGuard(new InMemoryLedger(), qLimits);
    (await guard.reserve(0.02, RUN, 'q1')).settle(0.02);
    await expect(guard.reserve(0.02, RUN, 'q2')).resolves.toBeDefined();
  });

  it('is not enforced without a queryId, and endQuery forgets the tally', async () => {
    const guard = new BudgetGuard(new InMemoryLedger(), qLimits);
    await expect(guard.reserve(0.5, RUN)).resolves.toBeDefined();
    (await guard.reserve(0.03, RUN, 'q1')).settle(0.03);
    await expect(guard.reserve(0.01, RUN, 'q1')).rejects.toMatchObject({ scope: 'query' });
    guard.endQuery('q1');
    await expect(guard.reserve(0.01, RUN, 'q1')).resolves.toBeDefined();
  });

  it('is not enforced when no queryUsd limit is configured', async () => {
    const guard = new BudgetGuard(new InMemoryLedger(), { runUsd: 100, dailyUsd: 100 });
    await expect(guard.reserve(5, RUN, 'q1')).resolves.toBeDefined();
  });
});
