import { LlmCallInsert, type LlmLedger, type SpendQuery } from '../schemas/llmCall.js';

/** Test/fallback ledger. Validates every row against the frozen contract. */
export class InMemoryLedger implements LlmLedger {
  readonly rows: Array<{ createdAt: Date; call: LlmCallInsert }> = [];

  constructor(private readonly now: () => Date = () => new Date()) {}

  record(call: LlmCallInsert): Promise<void> {
    try {
      this.rows.push({ createdAt: this.now(), call: LlmCallInsert.parse(call) });
      return Promise.resolve();
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
  }

  spentUsd(query: SpendQuery): Promise<number> {
    const total = this.rows
      .filter(
        (r) => r.createdAt >= query.since && (query.runId === null || r.call.runId === query.runId),
      )
      .reduce((sum, r) => sum + r.call.costUsd, 0);
    return Promise.resolve(total);
  }
}
