import type { LlmLedger } from '../schemas/llmCall.js';

export type BudgetScope = 'run' | 'daily' | 'query';

export class BudgetExceededError extends Error {
  readonly code: 'budget_run' | 'budget_daily' | 'budget_query';
  constructor(
    readonly scope: BudgetScope,
    readonly limitUsd: number,
    readonly spentUsd: number,
    readonly estimateUsd: number,
  ) {
    super(
      `Budget refused: ${scope} spend $${spentUsd.toFixed(4)} + estimate $${estimateUsd.toFixed(4)} would exceed $${limitUsd}`,
    );
    this.name = 'BudgetExceededError';
    this.code = `budget_${scope}`;
  }
}

/** The ledger could not be read, so spend is unknown and we refuse (fail closed). */
export class BudgetGuardUnavailableError extends Error {
  readonly code = 'budget_guard_unavailable';
  constructor(cause: unknown) {
    super('Budget refused: cannot read spend from the ledger (failing closed)', { cause });
    this.name = 'BudgetGuardUnavailableError';
  }
}

export interface BudgetLimits {
  runUsd: number;
  dailyUsd: number;
  /**
   * Hard cap on everything one query (one queryId, which may span several LLM
   * calls: rewrite, agent turns, rerank) may spend. Enforced only for calls that
   * pass a queryId. Comes from QUERY_HARD_CAP_USD.
   */
  queryUsd?: number;
}

export interface Reservation {
  /**
   * The call finished (or may have been billed): move `actualUsd` into settled
   * spend and free the reservation. Idempotent.
   */
  settle(actualUsd: number): void;
  /** The call certainly cost nothing (refused before send, 4xx). Idempotent. */
  release(): void;
}

export function startOfUtcDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

/** Query ids are short-lived; bound the in-memory table so a server cannot leak. */
const MAX_TRACKED_QUERIES = 10_000;

interface QueryTally {
  spent: number;
  inflight: number;
}

/**
 * Refuses a call BEFORE it is sent when `spent + in-flight + estimate` would
 * exceed the run, UTC-day or per-query limit. In-flight reservations make it
 * safe under p-limit concurrency. Local settled spend is kept per run, per UTC
 * day and per query as a floor, so a failed ledger write cannot silently lift
 * a cap. The per-query tally is process-local (the ledger contract has no query
 * dimension); a query lives in one process, so that is sufficient.
 */
export class BudgetGuard {
  private inflight = 0;
  private readonly localRun = new Map<string, number>();
  private readonly localDaily = new Map<string, number>();
  private readonly queries = new Map<string, QueryTally>();

  constructor(
    private readonly ledger: LlmLedger,
    private readonly limits: BudgetLimits,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Forget a finished query's tally (optional; the table is also bounded). */
  endQuery(queryId: string): void {
    this.queries.delete(queryId);
  }

  private tally(queryId: string): QueryTally {
    let t = this.queries.get(queryId);
    if (!t) {
      t = { spent: 0, inflight: 0 };
      this.queries.set(queryId, t);
      if (this.queries.size > MAX_TRACKED_QUERIES) {
        // Evict the oldest entry that has nothing in flight.
        for (const [id, v] of this.queries) {
          if (id !== queryId && v.inflight === 0) {
            this.queries.delete(id);
            break;
          }
        }
      }
    }
    return t;
  }

  async reserve(
    estimateUsd: number,
    runId: string | null,
    queryId: string | null = null,
  ): Promise<Reservation> {
    const now = this.now();
    const dayKey = startOfUtcDay(now).toISOString();
    const runKey = runId ?? '';

    let ledgerRun = 0;
    let ledgerDay: number;
    try {
      if (runId !== null) ledgerRun = await this.ledger.spentUsd({ since: new Date(0), runId });
      ledgerDay = await this.ledger.spentUsd({ since: startOfUtcDay(now), runId: null });
    } catch (err) {
      throw new BudgetGuardUnavailableError(err);
    }
    if (!Number.isFinite(ledgerRun) || !Number.isFinite(ledgerDay)) {
      throw new BudgetGuardUnavailableError(new Error('ledger returned a non-finite sum'));
    }

    // Synchronous from here: check and reserve are atomic w.r.t. other callers.
    const runSpent = Math.max(ledgerRun, this.localRun.get(runKey) ?? 0);
    const daySpent = Math.max(ledgerDay, this.localDaily.get(dayKey) ?? 0);
    if (runSpent + this.inflight + estimateUsd > this.limits.runUsd) {
      throw new BudgetExceededError(
        'run',
        this.limits.runUsd,
        runSpent + this.inflight,
        estimateUsd,
      );
    }
    if (daySpent + this.inflight + estimateUsd > this.limits.dailyUsd) {
      throw new BudgetExceededError(
        'daily',
        this.limits.dailyUsd,
        daySpent + this.inflight,
        estimateUsd,
      );
    }
    const queryCap = this.limits.queryUsd;
    const q = queryId !== null && queryCap !== undefined ? this.tally(queryId) : undefined;
    if (q && queryCap !== undefined && q.spent + q.inflight + estimateUsd > queryCap) {
      throw new BudgetExceededError('query', queryCap, q.spent + q.inflight, estimateUsd);
    }

    this.inflight += estimateUsd;
    if (q) q.inflight += estimateUsd;
    let done = false;
    const finish = (actual: number) => {
      if (done) return;
      done = true;
      this.inflight = Math.max(0, this.inflight - estimateUsd);
      if (q) {
        q.inflight = Math.max(0, q.inflight - estimateUsd);
        q.spent += actual;
      }
      if (actual > 0) {
        this.localRun.set(runKey, (this.localRun.get(runKey) ?? 0) + actual);
        this.localDaily.set(dayKey, (this.localDaily.get(dayKey) ?? 0) + actual);
      }
    };
    return {
      settle: finish,
      release: () => {
        finish(0);
      },
    };
  }
}
