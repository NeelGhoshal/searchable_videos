import { InMemoryLedger } from '../../src/llm/ledger.js';
import type { LlmCallInsert, LlmLedger, SpendQuery } from '../../src/schemas/llmCall.js';

/**
 * The ledger for live tests (CLAUDE.md rule 3: every Gemini call is recorded in
 * `llm_calls`, and the daily budget guard sums that table). With DATABASE_URL
 * set, every call goes to Postgres through `createPgLedger()`. Without it the
 * calls land in memory only, are invisible to the budget guard, and a loud
 * warning is printed.
 *
 * A non-`.test.ts` helper, so vitest does not collect it as a test file.
 * Not a test of its own: the live tests assert on `memory`, a mirror of every
 * row, because the Pg ledger has no read-back of rows.
 */
export interface DbModule {
  createPgLedger(): LlmLedger;
  closeDatabase(): Promise<void>;
}

export interface LiveLedger {
  /** Pass this to `createLlmContext`. */
  ledger: LlmLedger;
  /** Every row recorded through `ledger`, for assertions. */
  memory: InMemoryLedger;
  kind: 'pg' | 'memory';
  close(): Promise<void>;
}

/** Writes to `primary` first (a failure propagates), then mirrors into memory. `spentUsd` reads `primary`. */
class MirroredLedger implements LlmLedger {
  constructor(
    private readonly primary: LlmLedger,
    private readonly mirror: InMemoryLedger,
  ) {}

  async record(call: LlmCallInsert): Promise<void> {
    await this.primary.record(call);
    await this.mirror.record(call);
  }

  spentUsd(query: SpendQuery): Promise<number> {
    return this.primary.spentUsd(query);
  }
}

export async function openLiveLedger(
  opts: {
    databaseUrl?: string | undefined;
    /** Seam for tests; the default imports src/db. */
    loadDb?: () => Promise<DbModule>;
    warn?: (message: string) => void;
  } = {},
): Promise<LiveLedger> {
  const databaseUrl = 'databaseUrl' in opts ? opts.databaseUrl : process.env.DATABASE_URL;
  const warn =
    opts.warn ??
    ((m: string): void => {
      console.warn(m);
    });
  const memory = new InMemoryLedger();

  if (!databaseUrl) {
    warn(
      '!!! WARNING: DATABASE_URL is not set. Live calls are NOT recorded in llm_calls and the daily budget guard cannot see them (CLAUDE.md rule 3). Set DATABASE_URL, run pnpm db:up and db:migrate, and re-run.',
    );
    return { ledger: memory, memory, kind: 'memory', close: () => Promise.resolve() };
  }

  // DATABASE_URL is set: a Pg ledger that cannot load is an error, not a fallback.
  const db = await (opts.loadDb ?? (() => import('../../src/db/index.js')))();
  return {
    ledger: new MirroredLedger(db.createPgLedger(), memory),
    memory,
    kind: 'pg',
    close: () => db.closeDatabase(),
  };
}
