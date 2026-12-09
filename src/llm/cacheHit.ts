import type { LlmPurpose } from '../schemas/llmCall.js';
import type { LlmContext } from './generate.js';
import { redactSecrets } from './logger.js';

export interface CacheHitRecord {
  purpose: LlmPurpose;
  /** Requested model ID. */
  model: string;
  /** The `modelVersion` that produced the cached result, when known. */
  modelVersion?: string | null;
  runId?: string | null;
  tenantId?: string | null;
  promptVersion?: string | null;
  schemaVersion?: string | null;
  /** The caller's own cache key (sha256 hex), for example the describe cache key. */
  requestHash?: string | null;
  /** Video sha256, query id, etc. Never prompt text. */
  subjectRef?: string | null;
}

/**
 * Writes the ledger row for a result that a caller-owned cache served without
 * a Gemini call: `cache_hit`, 0 attempts and $0 (the `LlmCallInsert` contract).
 *
 * `generate()` writes these rows for its own response cache. A caller whose
 * cache key is not the request hash (describe: the Files URI would change it)
 * keeps its own store and uses this helper instead, so that "re-run makes 0
 * Gemini calls" stays checkable from the ledger. Like `generate()`, a failed
 * ledger write is logged and never thrown.
 */
export async function recordCacheHit(ctx: LlmContext, hit: CacheHitRecord): Promise<void> {
  try {
    await ctx.ledger.record({
      runId: hit.runId !== undefined ? hit.runId : (ctx.runId ?? null),
      tenantId: hit.tenantId ?? null,
      backend: ctx.client.backend,
      purpose: hit.purpose,
      model: hit.model,
      modelVersion: hit.modelVersion ?? null,
      promptVersion: hit.promptVersion ?? null,
      schemaVersion: hit.schemaVersion ?? null,
      requestHash: hit.requestHash ?? null,
      subjectRef: hit.subjectRef ?? null,
      inputTokens: 0,
      inputAudioTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      cachedTokens: 0,
      costUsd: 0,
      priceVersion: null,
      latencyMs: 0,
      attempts: 0,
      cacheHit: true,
      status: 'ok',
      finishReason: null,
      errorCode: null,
      error: null,
    });
  } catch (err) {
    const text = redactSecrets(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
    ctx.logger.error({ err: text.slice(0, 500), purpose: hit.purpose }, 'ledger write failed');
  }
}
