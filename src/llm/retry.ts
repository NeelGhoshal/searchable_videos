import pRetry from 'p-retry';

/** A server-suggested retry delay above this is treated as hopeless (fail fast). */
export const DEFAULT_MAX_HONORED_DELAY_MS = 60_000;

export interface RetryOptions {
  /** Retries after the first attempt. Default 4 (5 attempts). */
  retries?: number;
  minTimeoutMs?: number;
  maxTimeoutMs?: number;
  /** Fail fast when RetryInfo asks for a longer wait. Default 60s. */
  maxHonoredDelayMs?: number;
  /** Caller's remaining time budget; a RetryInfo delay beyond it fails fast. */
  deadlineMs?: number;
  signal?: AbortSignal | undefined;
  onRetry?: (info: { error: unknown; attemptNumber: number; retryDelayMs: number }) => void;
}

export interface RateLimitInfo {
  /** RetryInfo.retryDelay in ms, when the server sent one. */
  retryDelayMs: number | undefined;
  /** QuotaFailure shows a limit of 0: the quota is not merely exhausted, it is absent. */
  quotaZero: boolean;
}

/**
 * A 429 that retrying cannot fix (quota limit 0, or a retry delay beyond the
 * threshold/deadline). Carries code `quota_exhausted` into the ledger so it is
 * distinguishable from transient 429s.
 */
export class QuotaExhaustedError extends Error {
  readonly code = 'quota_exhausted';
  readonly status = 429;
  constructor(
    cause: unknown,
    readonly info: RateLimitInfo,
    readonly reason: 'quota_limit_zero' | 'retry_delay_too_long',
  ) {
    const delay =
      info.retryDelayMs === undefined
        ? ''
        : ` (server retryDelay ${Math.round(info.retryDelayMs / 1000)}s)`;
    super(
      reason === 'quota_limit_zero'
        ? `Quota exhausted: the quota limit is 0 for this key/model; retrying cannot help${delay}`
        : `Quota exhausted: server asked to wait too long to retry${delay}`,
      { cause },
    );
    this.name = 'QuotaExhaustedError';
  }
}

function codeOf(err: unknown): string | undefined {
  // Walk the cause chain: undici surfaces ECONNRESET as `TypeError('fetch failed')`
  // with the socket error in `cause`.
  let cur: unknown = err;
  for (let i = 0; i < 5 && typeof cur === 'object' && cur !== null; i++) {
    const code = (cur as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    cur = (cur as { cause?: unknown }).cause;
  }
  return undefined;
}

export function httpStatusOf(err: unknown): number | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const s = (err as { status?: unknown }).status;
  return typeof s === 'number' ? s : undefined;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

/** "57645s", "0.5s", "250ms", or protobuf {seconds, nanos}. */
function parseDurationMs(v: unknown): number | undefined {
  if (typeof v === 'string') {
    const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s)\s*$/.exec(v);
    if (!m?.[1]) return undefined;
    return Math.round(Number(m[1]) * (m[2] === 'ms' ? 1 : 1000));
  }
  if (isRecord(v)) {
    const sec = Number(v.seconds ?? 0);
    const nanos = Number(v.nanos ?? 0);
    if (Number.isFinite(sec) && Number.isFinite(nanos)) return Math.round(sec * 1000 + nanos / 1e6);
  }
  return undefined;
}

/** Collect google.rpc details from the error object or from a JSON message body. */
function detailsOf(err: unknown): unknown[] {
  if (!isRecord(err)) return [];
  const out: unknown[] = [];
  const direct = err.details;
  if (Array.isArray(direct)) out.push(...(direct as unknown[]));
  const message = typeof err.message === 'string' ? err.message : '';
  const start = message.indexOf('{');
  if (start >= 0) {
    try {
      const body: unknown = JSON.parse(message.slice(start));
      const inner = isRecord(body) && isRecord(body.error) ? body.error : body;
      if (isRecord(inner) && Array.isArray(inner.details))
        out.push(...(inner.details as unknown[]));
    } catch {
      // not JSON: fall through to the regex fallbacks below
    }
  }
  return out;
}

/** Extract RetryInfo and QuotaFailure from a Gemini/Google API error. */
export function parseRateLimitInfo(err: unknown): RateLimitInfo {
  let retryDelayMs: number | undefined;
  let quotaZero = false;
  for (const d of detailsOf(err)) {
    if (!isRecord(d)) continue;
    const type = typeof d['@type'] === 'string' ? d['@type'] : '';
    if (type.endsWith('RetryInfo') || 'retryDelay' in d) {
      const ms = parseDurationMs(d.retryDelay);
      if (ms !== undefined) retryDelayMs = Math.max(retryDelayMs ?? 0, ms);
    }
    if (Array.isArray(d.violations)) {
      for (const v of d.violations as unknown[]) {
        if (!isRecord(v)) continue;
        // Gemini API sends `quotaValue: "0"`; some surfaces send `limit: 0`.
        const raw = v.quotaValue ?? v.limit;
        if (
          (typeof raw === 'string' || typeof raw === 'number') &&
          raw !== '' &&
          Number(raw) === 0
        ) {
          quotaZero = true;
        }
      }
    }
  }
  const text = isRecord(err) && typeof err.message === 'string' ? err.message : '';
  if (!quotaZero && /\blimit:\s*0\b/i.test(text)) quotaZero = true;
  if (retryDelayMs === undefined) {
    const m = /"retryDelay"\s*:\s*"([\d.]+s)"/.exec(text) ?? /retry in ([\d.]+s)/i.exec(text);
    retryDelayMs = parseDurationMs(m?.[1]);
  }
  return { retryDelayMs, quotaZero };
}

/** Retry only on 429, 5xx and ECONNRESET (CLAUDE.md §2). Never on QuotaExhaustedError. */
export function isRetryable(err: unknown): boolean {
  if (err instanceof QuotaExhaustedError) return false;
  const status = httpStatusOf(err);
  if (status !== undefined) return status === 429 || (status >= 500 && status <= 599);
  return codeOf(err) === 'ECONNRESET';
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason as Error);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason as Error);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Exponential backoff with jitter (factor 2, randomize 1..2x), AbortSignal-aware:
 * aborting rejects with the signal's reason and stops all further attempts.
 *
 * 429 handling: when the server says the quota limit is 0, or RetryInfo asks for
 * a wait over `maxHonoredDelayMs` (or beyond `deadlineMs`), no retry is made and
 * a QuotaExhaustedError is thrown. Otherwise RetryInfo.retryDelay is honoured as
 * the minimum backoff. `fn` receives the 1-based attempt number.
 */
export async function withRetry<T>(
  fn: (attempt: number) => Promise<T>,
  opts: RetryOptions = {},
): Promise<T> {
  const maxHonored = opts.maxHonoredDelayMs ?? DEFAULT_MAX_HONORED_DELAY_MS;
  const limit = opts.deadlineMs === undefined ? maxHonored : Math.min(maxHonored, opts.deadlineMs);
  let attempt = 0;
  return pRetry(
    async () => {
      attempt += 1;
      try {
        return await fn(attempt);
      } catch (err) {
        if (httpStatusOf(err) === 429) {
          const info = parseRateLimitInfo(err);
          if (info.quotaZero) throw new QuotaExhaustedError(err, info, 'quota_limit_zero');
          if (info.retryDelayMs !== undefined && info.retryDelayMs > limit) {
            throw new QuotaExhaustedError(err, info, 'retry_delay_too_long');
          }
        }
        throw err;
      }
    },
    {
      retries: opts.retries ?? 4,
      factor: 2,
      minTimeout: opts.minTimeoutMs ?? 1000,
      maxTimeout: opts.maxTimeoutMs ?? 30_000,
      randomize: true,
      ...(opts.signal ? { signal: opts.signal } : {}),
      shouldRetry: ({ error }) => isRetryable(error),
      onFailedAttempt: async ({ error, attemptNumber, retryDelay }) => {
        if (retryDelay <= 0 || !isRetryable(error)) return;
        // Honour the server's RetryInfo as a floor on top of p-retry's own backoff.
        const serverMs = parseRateLimitInfo(error).retryDelayMs ?? 0;
        const total = Math.max(retryDelay, serverMs);
        opts.onRetry?.({ error, attemptNumber, retryDelayMs: total });
        if (serverMs > retryDelay) await sleep(serverMs - retryDelay, opts.signal);
      },
    },
  );
}
