import { sql, type Insertable } from 'kysely';
import {
  LlmCallInsert,
  type LlmLedger,
  type SpendQuery,
} from '../schemas/llmCall.js';
import { withSystem, type TxRunner } from './client.js';
import type { LlmCalls } from './types.js';

/** Map the validated contract object to its `llm_calls` row. Pure. */
export function llmCallToRow(call: LlmCallInsert): Insertable<LlmCalls> {
  return {
    run_id: call.runId,
    tenant_id: call.tenantId,
    backend: call.backend,
    purpose: call.purpose,
    model: call.model,
    model_version: call.modelVersion,
    prompt_version: call.promptVersion,
    schema_version: call.schemaVersion,
    request_hash: call.requestHash,
    subject_ref: call.subjectRef,
    input_tokens: call.inputTokens,
    input_audio_tokens: call.inputAudioTokens,
    output_tokens: call.outputTokens,
    thinking_tokens: call.thinkingTokens,
    cached_tokens: call.cachedTokens,
    cost_usd: call.costUsd,
    price_version: call.priceVersion,
    latency_ms: call.latencyMs,
    attempts: call.attempts,
    cache_hit: call.cacheHit,
    status: call.status,
    finish_reason: call.finishReason,
    error_code: call.errorCode,
    error: call.error,
  };
}

/**
 * Postgres-backed cost ledger (ADR-002 Decision E). llm_calls is a system
 * table, so it goes through `withSystem`. `run` is injectable for unit tests.
 * Any failure is thrown; the budget guard in src/llm fails closed on it.
 */
export function createPgLedger(run: TxRunner = withSystem): LlmLedger {
  return {
    async record(call: LlmCallInsert): Promise<void> {
      const valid = LlmCallInsert.parse(call);
      await run((trx) => trx.insertInto('llm_calls').values(llmCallToRow(valid)).execute());
    },

    async spentUsd(query: SpendQuery): Promise<number> {
      if (Number.isNaN(query.since.getTime())) {
        throw new TypeError('spentUsd: invalid `since` date');
      }
      const rows = await run((trx) => {
        let q = trx
          .selectFrom('llm_calls')
          .select(sql<string>`coalesce(sum(cost_usd), 0)::text`.as('total'))
          .where('created_at', '>=', query.since);
        if (query.runId !== null) q = q.where('run_id', '=', query.runId);
        return q.execute();
      });
      const total = Number(rows[0]?.total ?? '0');
      if (!Number.isFinite(total)) throw new Error('spentUsd: non-numeric sum from ledger');
      return total;
    },
  };
}
