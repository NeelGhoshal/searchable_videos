import { createHash } from 'node:crypto';
import type { Logger } from 'pino';
import { config, type Env } from '../config.js';
import type { LlmCallInsert, LlmLedger, LlmPurpose } from '../schemas/llmCall.js';
import {
  BudgetExceededError,
  BudgetGuard,
  BudgetGuardUnavailableError,
  type BudgetLimits,
} from './budget.js';
import { createGeminiClient } from './client.js';
import { createLogger, redactSecrets } from './logger.js';
import { PRICE_VERSION, UnknownModelPriceError, estimateCostUsd } from './pricing.js';
import { QuotaExhaustedError, httpStatusOf, withRetry, type RetryOptions } from './retry.js';
import {
  ZERO_USAGE,
  type GenerateRequest,
  type LlmClient,
  type LlmContents,
  type LlmUsage,
} from './types.js';

/** Used when a request has media parts and the caller gave no token estimate. */
export const MEDIA_FALLBACK_INPUT_TOKENS = 100_000;
/** Output ceiling assumed for the budget estimate when maxOutputTokens is unset. */
export const DEFAULT_OUTPUT_ESTIMATE_TOKENS = 8192;
/** Per-attempt wall-clock limit. */
export const DEFAULT_ATTEMPT_TIMEOUT_MS = 120_000;

export interface CachedGeneration {
  text: string;
  modelVersion: string | null;
  finishReason: string | null;
}

/** Content-addressed response cache. Key = requestHash. */
export interface LlmResponseCache {
  get(key: string): Promise<CachedGeneration | undefined>;
  set(key: string, value: CachedGeneration): Promise<void>;
}

export class InMemoryResponseCache implements LlmResponseCache {
  private readonly map = new Map<string, CachedGeneration>();
  get(key: string): Promise<CachedGeneration | undefined> {
    return Promise.resolve(this.map.get(key));
  }
  set(key: string, value: CachedGeneration): Promise<void> {
    this.map.set(key, value);
    return Promise.resolve();
  }
}

export interface LlmContext {
  client: LlmClient;
  ledger: LlmLedger;
  guard: BudgetGuard;
  logger: Logger;
  cache?: LlmResponseCache;
  /** Default run id for budget accounting; can be overridden per call. */
  runId?: string | null;
  retry?: Omit<RetryOptions, 'signal' | 'onRetry'>;
  attemptTimeoutMs?: number;
  now?: () => number;
}

export interface GenerateOptions {
  purpose: LlmPurpose;
  runId?: string | null;
  tenantId?: string | null;
  promptVersion?: string | null;
  schemaVersion?: string | null;
  /** Video sha256, query id, etc. Never prompt text. */
  subjectRef?: string | null;
  /**
   * Groups the LLM calls of one user query (rewrite, agent turns, rerank). The
   * guard refuses a call that would push the query past QUERY_HARD_CAP_USD.
   */
  queryId?: string | null;
  /** Input-token estimate for the budget guard (e.g. from countTokens). */
  estimatedInputTokens?: number;
  /** Set false to bypass the cache (e.g. --force-reprocess). Default true. */
  useCache?: boolean;
  signal?: AbortSignal;
}

export interface GenerateResult {
  text: string;
  modelVersion: string | null;
  finishReason: string | null;
  usage: LlmUsage;
  costUsd: number;
  cacheHit: boolean;
  attempts: number;
  latencyMs: number;
  requestHash: string;
}

export function createLlmContext(
  env: Env,
  ledger: LlmLedger,
  overrides: Partial<LlmContext> = {},
): LlmContext {
  const limits: BudgetLimits = {
    runUsd: env.BUDGET_RUN_USD,
    dailyUsd: env.BUDGET_DAILY_USD,
    queryUsd: env.QUERY_HARD_CAP_USD,
  };
  return {
    client: createGeminiClient(env),
    ledger,
    guard: new BudgetGuard(ledger, limits),
    logger: createLogger(env.LOG_LEVEL),
    ...overrides,
  };
}

/** Context from process env, for CLIs. */
export function createDefaultLlmContext(ledger: LlmLedger): LlmContext {
  return createLlmContext(config(), ledger);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  // JSON.stringify yields undefined for functions/symbols despite its typing.
  const json = JSON.stringify(value) as string | undefined;
  return json ?? 'null';
}

/** sha256 of the canonical request; doubles as the cache key. */
export function requestHashOf(
  req: GenerateRequest,
  promptVersion: string | null,
  schemaVersion: string | null,
): string {
  return createHash('sha256')
    .update(canonicalJson({ req, promptVersion, schemaVersion }))
    .digest('hex');
}

/** Crude pre-flight input estimate: 4 chars/token for text, a fixed guess for media. */
export function estimateInputTokens(contents: LlmContents): number {
  if (typeof contents === 'string') return Math.ceil(contents.length / 4);
  let tokens = 0;
  for (const part of contents) {
    tokens += 'text' in part ? Math.ceil(part.text.length / 4) : MEDIA_FALLBACK_INPUT_TOKENS;
  }
  return tokens;
}

function errorCodeOf(err: unknown): string {
  if (typeof err === 'object' && err !== null) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    const cause = (err as { cause?: unknown }).cause;
    if (typeof cause === 'object' && cause !== null) {
      const c = (cause as { code?: unknown }).code;
      if (typeof c === 'string') return c;
    }
  }
  const status = httpStatusOf(err);
  if (status !== undefined) return `http_${status}`;
  return err instanceof Error ? err.name : 'unknown';
}

function errorText(err: unknown): string {
  let raw = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  // Keep the upstream message for wrapped errors (e.g. which quota/model).
  if (err instanceof Error && err.cause instanceof Error) raw += ` | cause: ${err.cause.message}`;
  return redactSecrets(raw).slice(0, 2000);
}

/** True when a failed call might still have been billed by the provider. */
export function mayHaveBeenBilled(err: unknown, attempts: number): boolean {
  if (attempts === 0) return false;
  if (err instanceof QuotaExhaustedError) return false;
  const status = httpStatusOf(err);
  if (status !== undefined && status >= 400 && status < 500) return false;
  return true;
}

export class LlmAbortedError extends Error {
  readonly code = 'aborted';
  constructor(cause: unknown) {
    super('LLM call aborted', { cause });
    this.name = 'LlmAbortedError';
  }
}

/**
 * The single entry point for Gemini generation. Writes exactly one ledger row
 * per logical call: ok, error, aborted, budget_refused, or cache hit.
 * Order: cache lookup -> budget reserve (before sending) -> retried call -> ledger.
 */
export async function generate(
  ctx: LlmContext,
  req: GenerateRequest,
  opts: GenerateOptions,
): Promise<GenerateResult> {
  const clock = ctx.now ?? Date.now;
  const started = clock();
  const runId = opts.runId !== undefined ? opts.runId : (ctx.runId ?? null);
  const promptVersion = opts.promptVersion ?? null;
  const schemaVersion = opts.schemaVersion ?? null;
  const requestHash = requestHashOf(req, promptVersion, schemaVersion);

  const base = {
    runId,
    tenantId: opts.tenantId ?? null,
    backend: ctx.client.backend,
    purpose: opts.purpose,
    model: req.model,
    promptVersion,
    schemaVersion,
    requestHash,
    subjectRef: opts.subjectRef ?? null,
  } as const;

  const record = async (row: Omit<LlmCallInsert, keyof typeof base>): Promise<boolean> => {
    try {
      await ctx.ledger.record({ ...base, ...row });
      return true;
    } catch (err) {
      ctx.logger.error({ err: errorText(err), purpose: opts.purpose }, 'ledger write failed');
      return false;
    }
  };
  const rowDefaults = {
    modelVersion: null,
    inputTokens: 0,
    inputAudioTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    cachedTokens: 0,
    costUsd: 0,
    priceVersion: null,
    latencyMs: null,
    attempts: 0,
    cacheHit: false,
    finishReason: null,
    errorCode: null,
    error: null,
  } as const;

  // 1. Cache.
  if (ctx.cache && opts.useCache !== false) {
    const hit = await ctx.cache.get(requestHash);
    if (hit) {
      const latencyMs = clock() - started;
      await record({
        ...rowDefaults,
        modelVersion: hit.modelVersion,
        finishReason: hit.finishReason,
        latencyMs,
        cacheHit: true,
        status: 'ok',
      });
      ctx.logger.debug({ purpose: opts.purpose, requestHash }, 'llm cache hit');
      return {
        ...hit,
        usage: ZERO_USAGE,
        costUsd: 0,
        cacheHit: true,
        attempts: 0,
        latencyMs,
        requestHash,
      };
    }
  }

  // 2. Budget guard: refuse BEFORE sending. Unknown prices and an unreadable
  // ledger both fail closed.
  let reservation;
  let estimateUsd: number;
  try {
    estimateUsd = estimateCostUsd(
      {
        inputTokens: opts.estimatedInputTokens ?? estimateInputTokens(req.contents),
        outputTokens: req.maxOutputTokens ?? DEFAULT_OUTPUT_ESTIMATE_TOKENS,
      },
      req.model,
    );
    reservation = await ctx.guard.reserve(estimateUsd, runId, opts.queryId ?? null);
  } catch (err) {
    if (!(
      err instanceof BudgetExceededError ||
      err instanceof BudgetGuardUnavailableError ||
      err instanceof UnknownModelPriceError
    )) {
      throw err;
    }
    ctx.logger.warn(
      { purpose: opts.purpose, code: err.code, model: req.model },
      'llm call refused',
    );
    await record({
      ...rowDefaults,
      latencyMs: clock() - started,
      status: 'budget_refused',
      errorCode: err.code,
      error: errorText(err),
    });
    throw err;
  }

  // 3. The call, with retries. Each attempt has its own timeout.
  let attempts = 0;
  try {
    const raw = await withRetry(
      async () => {
        attempts += 1;
        const signal = AbortSignal.any([
          ...(opts.signal ? [opts.signal] : []),
          AbortSignal.timeout(ctx.attemptTimeoutMs ?? DEFAULT_ATTEMPT_TIMEOUT_MS),
        ]);
        return ctx.client.generateContent(req, signal);
      },
      {
        ...ctx.retry,
        signal: opts.signal,
        onRetry: ({ error, attemptNumber, retryDelayMs }) => {
          ctx.logger.warn(
            { purpose: opts.purpose, attemptNumber, retryDelayMs, err: errorText(error) },
            'llm call retrying',
          );
        },
      },
    );

    const costUsd = estimateCostUsd(raw.usage, req.model);
    reservation.settle(costUsd);
    const latencyMs = clock() - started;
    await record({
      ...rowDefaults,
      ...raw.usage,
      modelVersion: raw.modelVersion,
      costUsd,
      priceVersion: PRICE_VERSION,
      latencyMs,
      attempts,
      finishReason: raw.finishReason,
      status: 'ok',
    });
    if (ctx.cache && opts.useCache !== false && raw.text !== '') {
      // The call succeeded and its row is written: a cache failure must not
      // become a second (error) row for the same logical call.
      try {
        await ctx.cache.set(requestHash, {
          text: raw.text,
          modelVersion: raw.modelVersion,
          finishReason: raw.finishReason,
        });
      } catch (cacheErr) {
        ctx.logger.warn(
          { purpose: opts.purpose, requestHash, err: errorText(cacheErr) },
          'llm cache write failed',
        );
      }
    }
    ctx.logger.info(
      { purpose: opts.purpose, model: req.model, costUsd, latencyMs, attempts },
      'llm call ok',
    );
    return {
      text: raw.text,
      modelVersion: raw.modelVersion,
      finishReason: raw.finishReason,
      usage: raw.usage,
      costUsd,
      cacheHit: false,
      attempts,
      latencyMs,
      requestHash,
    };
  } catch (err) {
    // Billing policy on failure (conservative): if a request was sent and the
    // failure is ambiguous (timeout, abort, 5xx, network), the provider may have
    // billed it, so the guard keeps the reservation's ESTIMATE as settled spend
    // (an upper bound: it assumes maxOutputTokens). A definite rejection (4xx
    // incl. 429, quota exhausted) or nothing sent costs $0. The ledger row stays
    // at the truth we know (costUsd 0), so reported spend is not inflated.
    if (mayHaveBeenBilled(err, attempts)) reservation.settle(estimateUsd);
    else reservation.release();
    const aborted = opts.signal?.aborted === true;
    await record({
      ...rowDefaults,
      latencyMs: clock() - started,
      attempts,
      status: aborted ? 'aborted' : 'error',
      errorCode: aborted ? 'aborted' : errorCodeOf(err),
      error: errorText(err),
    });
    if (aborted) throw new LlmAbortedError(err);
    throw err;
  }
}

/** Free token count for dry-run estimates. Logged as purpose=count_tokens, $0. */
export async function countTokens(
  ctx: LlmContext,
  model: string,
  contents: LlmContents,
  opts: Pick<GenerateOptions, 'runId' | 'subjectRef' | 'signal'> = {},
): Promise<number> {
  const clock = ctx.now ?? Date.now;
  const started = clock();
  let attempts = 0;
  const row = {
    runId: opts.runId !== undefined ? opts.runId : (ctx.runId ?? null),
    tenantId: null,
    backend: ctx.client.backend,
    purpose: 'count_tokens',
    model,
    modelVersion: null,
    promptVersion: null,
    schemaVersion: null,
    requestHash: null,
    subjectRef: opts.subjectRef ?? null,
    inputAudioTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    cachedTokens: 0,
    costUsd: 0,
    priceVersion: PRICE_VERSION,
    finishReason: null,
  } as const;
  try {
    const tokens = await withRetry(
      (): Promise<number> => {
        attempts += 1;
        return ctx.client.countTokens(model, contents, opts.signal);
      },
      { ...ctx.retry, signal: opts.signal },
    );
    await ctx.ledger.record({
      ...row,
      inputTokens: tokens,
      latencyMs: clock() - started,
      attempts,
      cacheHit: false,
      status: 'ok',
      errorCode: null,
      error: null,
    });
    return tokens;
  } catch (err) {
    const aborted = opts.signal?.aborted === true;
    await ctx.ledger
      .record({
        ...row,
        inputTokens: 0,
        latencyMs: clock() - started,
        attempts,
        cacheHit: false,
        status: aborted ? 'aborted' : 'error',
        errorCode: aborted ? 'aborted' : errorCodeOf(err),
        error: errorText(err),
      })
      .catch((e: unknown) => {
        ctx.logger.error({ err: errorText(e) }, 'ledger write failed');
      });
    throw err;
  }
}
