import type { Logger } from 'pino';
import { BudgetGuard, type BudgetLimits } from '../../../src/llm/budget.js';
import { InMemoryResponseCache, type LlmContext } from '../../../src/llm/generate.js';
import { InMemoryLedger } from '../../../src/llm/ledger.js';
import { createLogger } from '../../../src/llm/logger.js';
import {
  type GenerateRequest,
  type LlmClient,
  type RawGenerateResult,
} from '../../../src/llm/types.js';
import type { LlmLedger } from '../../../src/schemas/llmCall.js';

export const silentLogger: Logger = createLogger('silent');

export function httpError(status: number): Error {
  return Object.assign(new Error(`HTTP ${status}`), { status });
}

export const OK_RESULT: RawGenerateResult = {
  text: 'ok',
  modelVersion: 'gemini-4-neon-001',
  finishReason: 'STOP',
  usage: {
    inputTokens: 1000,
    inputAudioTokens: 0,
    outputTokens: 100,
    thinkingTokens: 50,
    cachedTokens: 0,
  },
};

export interface FakeClient extends LlmClient {
  calls: GenerateRequest[];
}

/** `script` entries are consumed per call: a result, or an Error to throw. */
export function fakeClient(script: Array<RawGenerateResult | Error> = [OK_RESULT]): FakeClient {
  const calls: GenerateRequest[] = [];
  let i = 0;
  return {
    backend: 'gemini_api',
    calls,
    generateContent: (req) => {
      calls.push(req);
      const next = script[Math.min(i++, script.length - 1)];
      if (next === undefined || next instanceof Error) {
        return Promise.reject(next ?? new Error('empty script'));
      }
      return Promise.resolve(next);
    },
    countTokens: () => Promise.resolve(42),
    listModels: () => Promise.resolve(['gemini-4-neon']),
    modelExists: () => Promise.resolve(true),
  };
}

export function makeCtx(
  over: {
    client?: LlmClient;
    ledger?: LlmLedger;
    limits?: BudgetLimits;
    cache?: boolean;
  } = {},
): { ctx: LlmContext; ledger: LlmLedger; client: LlmClient } {
  const ledger = over.ledger ?? new InMemoryLedger();
  const client = over.client ?? fakeClient();
  const guard = new BudgetGuard(ledger, over.limits ?? { runUsd: 2, dailyUsd: 5 });
  const ctx: LlmContext = {
    client,
    ledger,
    guard,
    logger: silentLogger,
    retry: { retries: 2, minTimeoutMs: 1, maxTimeoutMs: 2 },
    ...(over.cache ? { cache: new InMemoryResponseCache() } : {}),
  };
  return { ctx, ledger, client };
}
