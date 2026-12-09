import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isRetryable, withRetry } from '../../../src/llm/retry.js';
import { httpError } from './helpers.js';

describe('isRetryable', () => {
  it('retries 429 and 5xx', () => {
    for (const s of [429, 500, 502, 503, 504]) expect(isRetryable(httpError(s))).toBe(true);
  });
  it('does not retry other 4xx', () => {
    for (const s of [400, 401, 403, 404, 408]) expect(isRetryable(httpError(s))).toBe(false);
  });
  it('retries ECONNRESET, also nested in cause', () => {
    expect(isRetryable(Object.assign(new Error('x'), { code: 'ECONNRESET' }))).toBe(true);
    const nested = new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
    expect(isRetryable(nested)).toBe(true);
  });
  it('does not retry arbitrary errors', () => {
    expect(isRetryable(new Error('boom'))).toBe(false);
    expect(isRetryable(Object.assign(new Error('x'), { code: 'ENOTFOUND' }))).toBe(false);
    expect(isRetryable('string')).toBe(false);
  });
});

describe('withRetry (fake timers)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // randomize multiplier = Math.random() + 1 = 1 -> exact 1000, 2000, ...
    vi.spyOn(Math, 'random').mockReturnValue(0);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('backs off exponentially on 429 then succeeds', async () => {
    const fn = vi
      .fn<(n: number) => Promise<string>>()
      .mockRejectedValueOnce(httpError(429))
      .mockRejectedValueOnce(httpError(503))
      .mockResolvedValue('done');
    const p = withRetry(fn, { retries: 4, minTimeoutMs: 1000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(fn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(fn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fn).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1999);
    expect(fn).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await expect(p).resolves.toBe('done');
    expect(fn).toHaveBeenCalledTimes(3);
    expect(fn.mock.calls.map((c) => c[0])).toEqual([1, 2, 3]);
  });

  it('does not retry a 400', async () => {
    const fn = vi.fn().mockRejectedValue(httpError(400));
    const p = withRetry(fn, { retries: 3, minTimeoutMs: 1000 });
    const assertion = expect(p).rejects.toThrow('HTTP 400');
    await vi.advanceTimersByTimeAsync(10_000);
    await assertion;
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('gives up after the retry budget and surfaces the last error', async () => {
    const fn = vi.fn().mockRejectedValue(httpError(500));
    const p = withRetry(fn, { retries: 2, minTimeoutMs: 100 });
    const assertion = expect(p).rejects.toThrow('HTTP 500');
    await vi.advanceTimersByTimeAsync(10_000);
    await assertion;
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('stops during backoff when the signal aborts', async () => {
    const ac = new AbortController();
    const fn = vi.fn().mockRejectedValue(httpError(429));
    const p = withRetry(fn, { retries: 5, minTimeoutMs: 1000, signal: ac.signal });
    const assertion = expect(p).rejects.toBeDefined();
    await vi.advanceTimersByTimeAsync(500);
    ac.abort(new Error('user cancelled'));
    await vi.advanceTimersByTimeAsync(10_000);
    await assertion;
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('does not call fn when the signal is already aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    const fn = vi.fn().mockResolvedValue('x');
    await expect(withRetry(fn, { signal: ac.signal })).rejects.toBeDefined();
    expect(fn).not.toHaveBeenCalled();
  });

  it('reports each retry via onRetry', async () => {
    const onRetry = vi.fn();
    const fn = vi.fn().mockRejectedValueOnce(httpError(429)).mockResolvedValue('ok');
    const p = withRetry(fn, { minTimeoutMs: 1000, onRetry });
    await vi.advanceTimersByTimeAsync(1000);
    await p;
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onRetry.mock.calls[0]?.[0]).toMatchObject({ attemptNumber: 1, retryDelayMs: 1000 });
  });
});
