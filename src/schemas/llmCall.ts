import { z } from 'zod';

/**
 * Contract for the `llm_calls` cost ledger (ADR-002, Decision E).
 * Frozen for P0. Changes need architect approval.
 *
 * One row per logical LLM call, including cache hits and budget refusals.
 * Rows never contain prompt or response text.
 */

export const LLM_PURPOSES = [
  'smoke',
  'describe',
  'describe_repair',
  'count_tokens',
  'embed',
  'rewrite',
  'agent',
  'rerank',
  'judge',
  'prelabel',
] as const;
export const LlmPurpose = z.enum(LLM_PURPOSES);
export type LlmPurpose = z.infer<typeof LlmPurpose>;

export const LlmCallStatus = z.enum(['ok', 'error', 'budget_refused', 'aborted']);
export type LlmCallStatus = z.infer<typeof LlmCallStatus>;

export const LlmBackend = z.enum(['gemini_api', 'vertex']);
export type LlmBackend = z.infer<typeof LlmBackend>;

const tokenCount = z.number().int().nonnegative();
const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

export const LlmCallInsert = z
  .strictObject({
    runId: z.uuid().nullable(),
    /** null = system call (smoke, eval, judge, embedding-cache fill). */
    tenantId: z.uuid().nullable(),
    backend: LlmBackend,
    purpose: LlmPurpose,
    /** Requested model ID. */
    model: z.string().min(1),
    /** `modelVersion` reported by the response; detects silent re-routing. */
    modelVersion: z.string().nullable(),
    promptVersion: z.string().nullable(),
    schemaVersion: z.string().nullable(),
    /** sha256 of the canonical request; equals the cache key. */
    requestHash: sha256Hex.nullable(),
    /** Video sha256, query id, etc. */
    subjectRef: z.string().nullable(),
    inputTokens: tokenCount,
    /** Subset of inputTokens; audio is priced separately. */
    inputAudioTokens: tokenCount,
    outputTokens: tokenCount,
    /** Billed as output. */
    thinkingTokens: tokenCount,
    cachedTokens: tokenCount,
    costUsd: z.number().nonnegative(),
    priceVersion: z.string().nullable(),
    /** Wall clock including retries. */
    latencyMs: z.number().int().nonnegative().nullable(),
    /** HTTP requests actually sent. 0 for cache hits and budget refusals. */
    attempts: z.number().int().min(0).max(32767),
    cacheHit: z.boolean(),
    status: LlmCallStatus,
    finishReason: z.string().nullable(),
    errorCode: z.string().nullable(),
    /** Redacted, at most 2000 chars. */
    error: z.string().max(2000).nullable(),
  })
  .refine((c) => !c.cacheHit || (c.attempts === 0 && c.costUsd === 0), {
    message: 'cache hits must have attempts = 0 and costUsd = 0',
  });
export type LlmCallInsert = z.infer<typeof LlmCallInsert>;

export interface SpendQuery {
  /** Inclusive lower bound on created_at. Daily budget uses UTC midnight. */
  since: Date;
  /** Restrict to one run, or null for all runs. */
  runId: string | null;
}

/**
 * Implemented by `createPgLedger()` in src/db (db-retrieval) and by an
 * in-memory ledger in src/llm for unit tests. The budget guard fails closed
 * if either method throws.
 */
export interface LlmLedger {
  /** Validates with LlmCallInsert and appends one row. */
  record(call: LlmCallInsert): Promise<void>;
  /** Sum of cost_usd matching the query, in USD. */
  spentUsd(query: SpendQuery): Promise<number>;
}
