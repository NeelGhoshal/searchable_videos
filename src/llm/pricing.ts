/**
 * Paid-tier prices in USD per 1M tokens. Sources: ADR-001 Decision 3 and, for
 * the gemini-4 family, aistudio.google.com/docs/pricing (fetched 2026-12-09).
 * Bump PRICE_VERSION whenever any number changes; the version is stored on every
 * ledger row so historic costs stay interpretable.
 */
import type { LlmUsage } from './types.js';

export const PRICE_VERSION = '2026-12-09';

export interface ModelPrice {
  /** $/1M text/image/video input tokens. */
  inputPer1M: number;
  /** $/1M audio input tokens (equal to inputPer1M when there is no audio rate). */
  audioInputPer1M: number;
  /** $/1M output tokens. Thinking tokens bill at this rate. */
  outputPer1M: number;
  /** $/1M cached input tokens. When absent, cached tokens bill at the input rate. */
  cachedInputPer1M?: number;
  /** Batch API rates ($/1M), when published. */
  batch?: { inputPer1M: number; outputPer1M: number };
  /**
   * Some models price prompts above a size threshold differently. Beyond
   * `thresholdTokens` the multipliers apply to the whole request.
   */
  longPrompt?: { thresholdTokens: number; inputMultiplier: number; outputMultiplier: number };
}

export const PRICES: Readonly<Record<string, ModelPrice>> = {
  // gemini-4 family: one input rate for every modality, no free tier.
  'gemini-4-neon': {
    inputPer1M: 3.0,
    audioInputPer1M: 3.0,
    outputPer1M: 15.0,
    cachedInputPer1M: 0.15,
    batch: { inputPer1M: 1.5, outputPer1M: 7.5 },
  },
  'gemini-4-carbon': {
    inputPer1M: 4.0,
    audioInputPer1M: 4.0,
    outputPer1M: 20.0,
    cachedInputPer1M: 0.2,
    batch: { inputPer1M: 2.0, outputPer1M: 10.0 },
  },
  'gemini-4-hydrogen': {
    inputPer1M: 1.5,
    audioInputPer1M: 1.5,
    outputPer1M: 7.5,
    cachedInputPer1M: 0.075,
  },
  'gemini-3-flash-preview': { inputPer1M: 0.5, audioInputPer1M: 1.0, outputPer1M: 3.0 },
  // ADR-001 gives no separate audio price for the lite models: assume = text.
  'gemini-3.5-flash-lite': { inputPer1M: 0.3, audioInputPer1M: 0.3, outputPer1M: 2.5 },
  'gemini-3.1-flash-lite': { inputPer1M: 0.25, audioInputPer1M: 0.25, outputPer1M: 1.5 },
  // Verified 2026-12-09 on aistudio.google.com/docs/pricing: prompts > 200k bill
  // input $4.00 (2x) and output $18.00 (1.5x). Batch is $1/$6, and $2/$9 above 200k.
  'gemini-3.1-pro-preview': {
    inputPer1M: 2.0,
    audioInputPer1M: 2.0,
    outputPer1M: 12.0,
    batch: { inputPer1M: 1.0, outputPer1M: 6.0 },
    longPrompt: { thresholdTokens: 200_000, inputMultiplier: 2, outputMultiplier: 1.5 },
  },
  // Verified 2026-12-09 on aistudio.google.com/docs/pricing: $0.15 standard, $0.075 batch.
  'gemini-embedding-001': {
    inputPer1M: 0.15,
    audioInputPer1M: 0.15,
    outputPer1M: 0,
    batch: { inputPer1M: 0.075, outputPer1M: 0 },
  },
};

export class UnknownModelPriceError extends Error {
  readonly code = 'unknown_model_price';
  constructor(model: string) {
    super(`No price configured for model "${model}" in src/llm/pricing.ts`);
    this.name = 'UnknownModelPriceError';
  }
}

export function priceFor(model: string): ModelPrice {
  const price = PRICES[model.replace(/^models\//, '')];
  if (!price) throw new UnknownModelPriceError(model);
  return price;
}

export interface CostOptions {
  /** Use the Batch API rates (throws if the model has none). */
  batch?: boolean;
}

/**
 * Cost of one call. Thinking tokens bill as output; audio input bills at the
 * audio rate and is a subset of inputTokens; cached tokens (a subset of the
 * non-audio input) bill at the cached rate when the model has one.
 * Throws UnknownModelPriceError for unpriced models: callers (the budget
 * guard) must treat that as a refusal, never as $0.
 */
export function estimateCostUsd(
  usage: Partial<LlmUsage>,
  model: string,
  opts: CostOptions = {},
): number {
  const p = priceFor(model);
  let inRate = p.inputPer1M;
  let audioRate = p.audioInputPer1M;
  let outRate = p.outputPer1M;
  let cachedRate = p.cachedInputPer1M ?? p.inputPer1M;
  if (opts.batch) {
    if (!p.batch) throw new Error(`No batch price for model "${model}"`);
    // Batch discounts the standard rates; keep audio/cached at the same ratio.
    const ratio = p.batch.inputPer1M / p.inputPer1M;
    inRate = p.batch.inputPer1M;
    audioRate = p.audioInputPer1M * ratio;
    cachedRate = cachedRate * ratio;
    outRate = p.batch.outputPer1M;
  }
  const input = usage.inputTokens ?? 0;
  const audio = Math.min(usage.inputAudioTokens ?? 0, input);
  const nonAudio = input - audio;
  const cached = Math.min(usage.cachedTokens ?? 0, nonAudio);
  const output = (usage.outputTokens ?? 0) + (usage.thinkingTokens ?? 0);
  const long = p.longPrompt && input > p.longPrompt.thresholdTokens ? p.longPrompt : undefined;
  const inMul = long?.inputMultiplier ?? 1;
  const outMul = long?.outputMultiplier ?? 1;
  return (
    ((nonAudio - cached) * inRate * inMul +
      cached * cachedRate * inMul +
      audio * audioRate * inMul +
      output * outRate * outMul) /
    1_000_000
  );
}
