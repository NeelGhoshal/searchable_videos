import { describe, expect, it, vi } from 'vitest';
import {
  LlmAbortedError,
  generate,
  mayHaveBeenBilled,
  requestHashOf,
} from '../../../src/llm/generate.js';
import { InMemoryLedger } from '../../../src/llm/ledger.js';
import { redactSecrets } from '../../../src/llm/logger.js';
import type { LlmLedger } from '../../../src/schemas/llmCall.js';
import { OK_RESULT, fakeClient, httpError, makeCtx } from './helpers.js';

const REQ = { model: 'gemini-4-neon', contents: 'hello' };
const opts = { purpose: 'smoke' as const };

function rows(ledger: LlmLedger) {
  if (!(ledger instanceof InMemoryLedger)) throw new Error('expected InMemoryLedger');
  return ledger.rows.map((r) => r.call);
}

describe('generate', () => {
  it('writes exactly one ok row with cost, tokens and attempts', async () => {
    const { ctx, ledger } = makeCtx();
    const res = await generate(ctx, REQ, { ...opts, subjectRef: 'abc' });
    expect(res.text).toBe('ok');
    const [row, ...rest] = rows(ledger);
    expect(rest).toHaveLength(0);
    expect(row).toMatchObject({
      status: 'ok',
      purpose: 'smoke',
      model: 'gemini-4-neon',
      modelVersion: 'gemini-4-neon-001',
      backend: 'gemini_api',
      tenantId: null,
      subjectRef: 'abc',
      attempts: 1,
      cacheHit: false,
      inputTokens: 1000,
      outputTokens: 100,
      thinkingTokens: 50,
      priceVersion: '2026-12-09',
    });
    // 1000*3 + 150*15 per 1M
    expect(row?.costUsd).toBeCloseTo((3000 + 2250) / 1e6, 10);
    expect(row?.requestHash).toBe(requestHashOf(REQ, null, null));
  });

  it('retries transient errors and records attempts on one row', async () => {
    const client = fakeClient([httpError(503), httpError(429), OK_RESULT]);
    const { ctx, ledger } = makeCtx({ client });
    ctx.retry = { retries: 3, minTimeoutMs: 1, maxTimeoutMs: 2 };
    await generate(ctx, REQ, opts);
    expect(rows(ledger)).toHaveLength(1);
    expect(rows(ledger)[0]).toMatchObject({ status: 'ok', attempts: 3 });
  });

  it('records an error row (no spend) for a non-retryable failure and rethrows', async () => {
    const { ctx, ledger } = makeCtx({ client: fakeClient([httpError(400)]) });
    await expect(generate(ctx, REQ, opts)).rejects.toThrow('HTTP 400');
    expect(rows(ledger)).toHaveLength(1);
    expect(rows(ledger)[0]).toMatchObject({
      status: 'error',
      attempts: 1,
      costUsd: 0,
      errorCode: 'http_400',
    });
  });

  it('records a budget_refused row, sends nothing, and fails before the HTTP call', async () => {
    const client = fakeClient();
    const { ctx, ledger } = makeCtx({ client, limits: { runUsd: 0.000001, dailyUsd: 5 } });
    await expect(generate(ctx, REQ, opts)).rejects.toMatchObject({ code: 'budget_run' });
    expect(client.calls).toHaveLength(0);
    expect(rows(ledger)).toHaveLength(1);
    expect(rows(ledger)[0]).toMatchObject({
      status: 'budget_refused',
      attempts: 0,
      costUsd: 0,
      errorCode: 'budget_run',
    });
  });

  it('refuses an unknown model (fail closed) with a refusal row, not a $0 call', async () => {
    const client = fakeClient();
    const { ctx, ledger } = makeCtx({ client });
    await expect(generate(ctx, { ...REQ, model: 'gemini-mystery' }, opts)).rejects.toMatchObject({
      code: 'unknown_model_price',
    });
    expect(client.calls).toHaveLength(0);
    expect(rows(ledger)[0]).toMatchObject({
      status: 'budget_refused',
      errorCode: 'unknown_model_price',
    });
  });

  it('fails closed when the ledger cannot report spend, and still tries to record the refusal', async () => {
    const record = vi.fn(() => Promise.resolve());
    const ledger: LlmLedger = {
      record,
      spentUsd: () => Promise.reject(new Error('db down')),
    };
    const client = fakeClient();
    const { ctx } = makeCtx({ client, ledger });
    await expect(generate(ctx, REQ, opts)).rejects.toMatchObject({
      code: 'budget_guard_unavailable',
    });
    expect(client.calls).toHaveLength(0);
    expect(record).toHaveBeenCalledTimes(1);
  });

  it('still throws the budget error if the refusal row cannot be written', async () => {
    const ledger: LlmLedger = {
      record: () => Promise.reject(new Error('db down')),
      spentUsd: () => Promise.reject(new Error('db down')),
    };
    const { ctx } = makeCtx({ ledger });
    await expect(generate(ctx, REQ, opts)).rejects.toMatchObject({
      code: 'budget_guard_unavailable',
    });
  });

  it('cache hit: one row, cacheHit true, zero attempts and cost, no HTTP call', async () => {
    const client = fakeClient();
    const { ctx, ledger } = makeCtx({ client, cache: true });
    const first = await generate(ctx, REQ, { ...opts, promptVersion: 'p1', schemaVersion: '1' });
    const second = await generate(ctx, REQ, { ...opts, promptVersion: 'p1', schemaVersion: '1' });
    expect(client.calls).toHaveLength(1);
    expect(second.cacheHit).toBe(true);
    expect(second.text).toBe(first.text);
    const all = rows(ledger);
    expect(all).toHaveLength(2);
    expect(all[1]).toMatchObject({
      cacheHit: true,
      attempts: 0,
      costUsd: 0,
      inputTokens: 0,
      status: 'ok',
      promptVersion: 'p1',
      schemaVersion: '1',
    });
  });

  it('cache key changes with prompt version, schema version and model', async () => {
    const client = fakeClient();
    const { ctx } = makeCtx({ client, cache: true });
    await generate(ctx, REQ, { ...opts, promptVersion: 'p1', schemaVersion: '1' });
    await generate(ctx, REQ, { ...opts, promptVersion: 'p2', schemaVersion: '1' });
    await generate(ctx, REQ, { ...opts, promptVersion: 'p1', schemaVersion: '2' });
    await generate(
      ctx,
      { ...REQ, model: 'gemini-3-flash-preview' },
      { ...opts, promptVersion: 'p1', schemaVersion: '1' },
    );
    expect(client.calls).toHaveLength(4);
  });

  it('useCache=false bypasses the cache', async () => {
    const client = fakeClient();
    const { ctx } = makeCtx({ client, cache: true });
    await generate(ctx, REQ, opts);
    await generate(ctx, REQ, { ...opts, useCache: false });
    expect(client.calls).toHaveLength(2);
  });

  it('requestHash is stable under key order', () => {
    expect(requestHashOf({ model: 'm', contents: 'x', temperature: 0 }, 'p', '1')).toBe(
      requestHashOf({ temperature: 0, contents: 'x', model: 'm' }, 'p', '1'),
    );
  });

  it('aborted call: propagates the signal, writes an aborted row, throws LlmAbortedError', async () => {
    const ac = new AbortController();
    let seen: AbortSignal | undefined;
    const client = fakeClient();
    client.generateContent = (_req, signal) => {
      seen = signal;
      return new Promise((_res, rej) => {
        signal?.addEventListener('abort', () => {
          rej(signal.reason as Error);
        });
      });
    };
    const { ctx, ledger } = makeCtx({ client });
    const p = generate(ctx, REQ, { ...opts, signal: ac.signal });
    await vi.waitFor(() => {
      expect(seen).toBeDefined();
    });
    ac.abort(new Error('client went away'));
    await expect(p).rejects.toBeInstanceOf(LlmAbortedError);
    expect(rows(ledger)).toHaveLength(1);
    expect(rows(ledger)[0]).toMatchObject({ status: 'aborted', errorCode: 'aborted' });
  });

  it('a failed ok-row write does not lose the response but still counts against the run budget', async () => {
    const base = new InMemoryLedger();
    const flaky: LlmLedger = {
      record: () => Promise.reject(new Error('write failed')),
      spentUsd: (q) => base.spentUsd(q),
    };
    const { ctx } = makeCtx({ ledger: flaky, limits: { runUsd: 0.0053, dailyUsd: 5 } });
    ctx.runId = '11111111-1111-4111-8111-111111111111';
    const res = await generate(ctx, { ...REQ, maxOutputTokens: 10 }, opts);
    expect(res.costUsd).toBeGreaterThan(0.005);
    await expect(
      generate(ctx, { ...REQ, maxOutputTokens: 10 }, { ...opts, useCache: false }),
    ).rejects.toMatchObject({
      code: 'budget_run',
    });
  });

  it('never stores prompt or response text or secrets in the row', async () => {
    const { ctx, ledger } = makeCtx({
      client: fakeClient([
        Object.assign(new Error('bad key=AIzaSyA1234567890123456789012345678901'), { status: 400 }),
      ]),
    });
    await expect(generate(ctx, { ...REQ, contents: 'SECRET PROMPT' }, opts)).rejects.toThrow();
    const json = JSON.stringify(rows(ledger));
    expect(json).not.toContain('SECRET PROMPT');
    expect(json).not.toContain('AIzaSy');
  });
});

describe('redactSecrets', () => {
  it('scrubs API keys in several shapes', () => {
    const key = 'AIzaSyA1234567890123456789012345678901';
    expect(redactSecrets(`url?key=${key}&x=1`)).not.toContain(key);
    expect(redactSecrets(`raw ${key}`)).not.toContain(key);
    expect(redactSecrets('Authorization: Bearer abcdef123456789')).not.toContain('abcdef123456789');
    expect(redactSecrets('apiKey: "s3cr3t-value"')).not.toContain('s3cr3t-value');
  });
});

describe('generate: query cap, cache failure, failure billing', () => {
  it('refuses over the query cap BEFORE sending and records a budget_refused row', async () => {
    const client = fakeClient();
    const { ctx, ledger } = makeCtx({
      client,
      limits: { runUsd: 100, dailyUsd: 100, queryUsd: 0.0001 },
    });
    await expect(
      generate(ctx, { ...REQ, maxOutputTokens: 1000 }, { ...opts, queryId: 'q1' }),
    ).rejects.toMatchObject({ code: 'budget_query', scope: 'query' });
    expect(client.calls).toHaveLength(0);
    expect(rows(ledger)).toHaveLength(1);
    expect(rows(ledger)[0]).toMatchObject({
      status: 'budget_refused',
      errorCode: 'budget_query',
      attempts: 0,
      costUsd: 0,
    });
  });

  it('enforces the cap across several calls of the same query using actual spend', async () => {
    // each call settles at 0.00525 (1000 in, 150 out/think); cap fits one, not two
    const client = fakeClient();
    const { ctx } = makeCtx({ client, limits: { runUsd: 100, dailyUsd: 100, queryUsd: 0.0053 } });
    const o = { ...opts, queryId: 'q1', useCache: false };
    await generate(ctx, { ...REQ, maxOutputTokens: 10 }, o);
    await expect(generate(ctx, { ...REQ, maxOutputTokens: 10 }, o)).rejects.toMatchObject({
      code: 'budget_query',
    });
    // a different query is unaffected
    await expect(
      generate(ctx, { ...REQ, maxOutputTokens: 10 }, { ...o, queryId: 'q2' }),
    ).resolves.toBeDefined();
  });

  it('a cache write failure is logged, returns the result, and leaves exactly one ok row', async () => {
    const { ctx, ledger } = makeCtx({ cache: true });
    const warn = vi.spyOn(ctx.logger, 'warn');
    if (!ctx.cache) throw new Error('cache expected');
    vi.spyOn(ctx.cache, 'set').mockRejectedValue(new Error('cache down'));
    const res = await generate(ctx, REQ, opts);
    expect(res.text).toBe('ok');
    expect(rows(ledger)).toHaveLength(1);
    expect(rows(ledger)[0]).toMatchObject({ status: 'ok', cacheHit: false });
    expect(warn).toHaveBeenCalledWith(expect.anything(), 'llm cache write failed');
  });

  it('ambiguous failure after send (timeout/5xx) keeps the reservation estimate as spend', async () => {
    const client = fakeClient([Object.assign(new Error('socket hang up'), { status: 503 })]);
    const { ctx, ledger } = makeCtx({ client, limits: { runUsd: 0.005, dailyUsd: 100 } });
    ctx.retry = { retries: 0 };
    ctx.runId = '11111111-1111-4111-8111-111111111111';
    // estimate = 2 in + 1000 out at $15/M = ~$0.015 > run cap 0.005 -> use smaller out
    const req = { ...REQ, maxOutputTokens: 200 }; // ~$0.003
    await expect(generate(ctx, req, opts)).rejects.toThrow();
    // ledger row is truthful: failed, $0
    expect(rows(ledger)[0]).toMatchObject({ status: 'error', costUsd: 0, attempts: 1 });
    // but the guard counted ~$0.003, so a second identical call no longer fits under 0.005
    await expect(generate(ctx, req, { ...opts, useCache: false })).rejects.toMatchObject({
      code: 'budget_run',
    });
  });

  it('a definite 4xx rejection releases the reservation at $0', async () => {
    const client = fakeClient([httpError(400), OK_RESULT]);
    const { ctx } = makeCtx({ client, limits: { runUsd: 0.005, dailyUsd: 100 } });
    const req = { ...REQ, maxOutputTokens: 200 };
    await expect(generate(ctx, req, opts)).rejects.toThrow('HTTP 400');
    await expect(generate(ctx, req, { ...opts, useCache: false })).resolves.toBeDefined();
  });

  it('an abort after send is treated as possibly billed', () => {
    expect(mayHaveBeenBilled(new Error('aborted'), 1)).toBe(true);
    expect(mayHaveBeenBilled(new Error('x'), 0)).toBe(false);
    expect(mayHaveBeenBilled(httpError(429), 1)).toBe(false);
    expect(mayHaveBeenBilled(httpError(401), 1)).toBe(false);
    expect(mayHaveBeenBilled(httpError(500), 1)).toBe(true);
  });
});

describe('redactSecrets for CLI output', () => {
  it('scrubs passwords in connection strings', () => {
    const out = redactSecrets('connect ECONNREFUSED postgres://app_user:hunter2@127.0.0.1:5433/db');
    expect(out).not.toContain('hunter2');
    expect(out).toContain('app_user');
  });
});
