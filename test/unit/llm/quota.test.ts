import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generate } from '../../../src/llm/generate.js';
import {
  QuotaExhaustedError,
  isRetryable,
  parseRateLimitInfo,
  withRetry,
} from '../../../src/llm/retry.js';
import quotaZero from '../../fixtures/gemini/error-429-quota-zero.json' with { type: 'json' };
import transient from '../../fixtures/gemini/error-429-transient.json' with { type: 'json' };
import { fakeClient, makeCtx } from './helpers.js';
import { InMemoryLedger } from '../../../src/llm/ledger.js';

/** Mirrors the SDK's ApiError: message is the JSON body, status is the HTTP code. */
function apiError429(body: unknown): Error {
  return Object.assign(new Error(JSON.stringify(body)), { status: 429 });
}

describe('parseRateLimitInfo', () => {
  it('reads RetryInfo and a zero QuotaFailure from the JSON message', () => {
    expect(parseRateLimitInfo(apiError429(quotaZero))).toEqual({
      retryDelayMs: 57_645_000,
      quotaZero: true,
    });
  });

  it('reports a transient 429 as retryable with its delay', () => {
    expect(parseRateLimitInfo(apiError429(transient))).toEqual({
      retryDelayMs: 2000,
      quotaZero: false,
    });
  });

  it('reads details directly from the error object and protobuf durations', () => {
    const err = Object.assign(new Error('x'), {
      status: 429,
      details: [
        {
          '@type': 'type.googleapis.com/google.rpc.RetryInfo',
          retryDelay: { seconds: '3', nanos: 500_000_000 },
        },
        { violations: [{ limit: 0 }] },
      ],
    });
    expect(parseRateLimitInfo(err)).toEqual({ retryDelayMs: 3500, quotaZero: true });
  });

  it('falls back to message text', () => {
    const err = Object.assign(new Error('Quota exceeded ..., limit: 0, model: m. retry in 34.5s'), {
      status: 429,
    });
    expect(parseRateLimitInfo(err)).toEqual({ retryDelayMs: 34_500, quotaZero: true });
  });

  it('returns nothing special for plain errors', () => {
    expect(parseRateLimitInfo(new Error('boom'))).toEqual({
      retryDelayMs: undefined,
      quotaZero: false,
    });
    expect(parseRateLimitInfo(undefined)).toEqual({ retryDelayMs: undefined, quotaZero: false });
  });
});

describe('withRetry 429 handling (fake timers)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('fails fast with quota_exhausted when the quota limit is 0: one attempt, no waiting', async () => {
    const fn = vi.fn().mockRejectedValue(apiError429(quotaZero));
    const p = withRetry(fn, { retries: 4, minTimeoutMs: 1000 });
    const assertion = expect(p).rejects.toMatchObject({
      name: 'QuotaExhaustedError',
      code: 'quota_exhausted',
      status: 429,
      reason: 'quota_limit_zero',
    });
    await vi.advanceTimersByTimeAsync(0); // no timers should be needed
    await assertion;
    expect(fn).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('fails fast when RetryInfo.retryDelay exceeds the threshold, even with a non-zero quota', async () => {
    const body = {
      error: {
        ...transient.error,
        details: [
          transient.error.details[0],
          { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '61s' },
        ],
      },
    };
    const fn = vi.fn().mockRejectedValue(apiError429(body));
    const p = withRetry(fn, { minTimeoutMs: 1000 });
    const assertion = expect(p).rejects.toMatchObject({
      code: 'quota_exhausted',
      reason: 'retry_delay_too_long',
    });
    await vi.advanceTimersByTimeAsync(0);
    await assertion;
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('fails fast when the delay is past the caller deadline', async () => {
    const fn = vi.fn().mockRejectedValue(apiError429(transient)); // asks for 2s
    const p = withRetry(fn, { minTimeoutMs: 100, deadlineMs: 1500 });
    const assertion = expect(p).rejects.toBeInstanceOf(QuotaExhaustedError);
    await vi.advanceTimersByTimeAsync(0);
    await assertion;
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('honours RetryInfo.retryDelay as the minimum backoff for a transient 429', async () => {
    const fn = vi
      .fn<(n: number) => Promise<string>>()
      .mockRejectedValueOnce(apiError429(transient))
      .mockResolvedValue('done');
    const onRetry = vi.fn();
    const p = withRetry(fn, { minTimeoutMs: 100, onRetry });
    await vi.advanceTimersByTimeAsync(1999);
    expect(fn).toHaveBeenCalledTimes(1); // own backoff would have retried at 100ms
    await vi.advanceTimersByTimeAsync(1);
    await expect(p).resolves.toBe('done');
    expect(fn).toHaveBeenCalledTimes(2);
    expect(onRetry.mock.calls[0]?.[0]).toMatchObject({ retryDelayMs: 2000 });
  });

  it('keeps its own backoff when it is longer than RetryInfo', async () => {
    const fn = vi
      .fn<(n: number) => Promise<string>>()
      .mockRejectedValueOnce(apiError429(transient)) // 2s
      .mockResolvedValue('done');
    const p = withRetry(fn, { minTimeoutMs: 5000 });
    await vi.advanceTimersByTimeAsync(4999);
    expect(fn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(p).resolves.toBe('done');
  });

  it('abort during the honoured RetryInfo wait stops retrying', async () => {
    const ac = new AbortController();
    const fn = vi.fn().mockRejectedValue(apiError429(transient));
    const p = withRetry(fn, { minTimeoutMs: 100, signal: ac.signal });
    const assertion = expect(p).rejects.toBeDefined();
    await vi.advanceTimersByTimeAsync(500);
    ac.abort(new Error('cancelled'));
    await vi.advanceTimersByTimeAsync(10_000);
    await assertion;
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('QuotaExhaustedError is never itself retryable', () => {
    expect(
      isRetryable(
        new QuotaExhaustedError(
          new Error('x'),
          { retryDelayMs: 1, quotaZero: true },
          'quota_limit_zero',
        ),
      ),
    ).toBe(false);
  });
});

describe('generate with a hopeless 429', () => {
  it('sends once and records one error row with errorCode quota_exhausted', async () => {
    const client = fakeClient([apiError429(quotaZero)]);
    const { ctx, ledger } = makeCtx({ client });
    ctx.retry = { retries: 4, minTimeoutMs: 1, maxTimeoutMs: 2 };
    await expect(
      generate(ctx, { model: 'gemini-4-neon', contents: 'hi' }, { purpose: 'smoke' }),
    ).rejects.toMatchObject({ code: 'quota_exhausted' });
    expect(client.calls).toHaveLength(1);
    if (!(ledger instanceof InMemoryLedger)) throw new Error('expected InMemoryLedger');
    expect(ledger.rows).toHaveLength(1);
    const row = ledger.rows[0]?.call;
    expect(row).toMatchObject({
      status: 'error',
      errorCode: 'quota_exhausted',
      attempts: 1,
      costUsd: 0,
    });
    expect(row?.error).toContain('limit is 0');
  });

  it('a transient 429 is retried and recorded as a normal ok row with attempts 2', async () => {
    const client = fakeClient([
      apiError429({ error: { code: 429, message: 'slow down', details: [] } }),
      {
        text: 'ok',
        modelVersion: 'v',
        finishReason: 'STOP',
        usage: {
          inputTokens: 1,
          inputAudioTokens: 0,
          outputTokens: 1,
          thinkingTokens: 0,
          cachedTokens: 0,
        },
      },
    ]);
    const { ctx, ledger } = makeCtx({ client });
    await generate(ctx, { model: 'gemini-4-neon', contents: 'hi' }, { purpose: 'smoke' });
    if (!(ledger instanceof InMemoryLedger)) throw new Error('expected InMemoryLedger');
    expect(ledger.rows[0]?.call).toMatchObject({ status: 'ok', attempts: 2 });
  });
});
