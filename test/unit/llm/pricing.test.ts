import { describe, expect, it } from 'vitest';
import {
  PRICES,
  PRICE_VERSION,
  UnknownModelPriceError,
  estimateCostUsd,
} from '../../../src/llm/pricing.js';
import { usageFromMetadata } from '../../../src/llm/client.js';
import fixture from '../../fixtures/gemini/usage-audio.json' with { type: 'json' };

describe('estimateCostUsd', () => {
  it('prices gemini-4-neon at $3/$15 per 1M with thinking billed as output', () => {
    const usd = estimateCostUsd(
      { inputTokens: 1_000_000, outputTokens: 100_000, thinkingTokens: 100_000 },
      'gemini-4-neon',
    );
    expect(usd).toBeCloseTo(3 + 0.2 * 15, 10);
  });

  it('applies the cached rate to cached tokens', () => {
    const usd = estimateCostUsd(
      { inputTokens: 1_000_000, cachedTokens: 1_000_000 },
      'gemini-4-neon',
    );
    expect(usd).toBeCloseTo(0.15, 10);
  });

  it('prices audio separately where a model has an audio rate', () => {
    // gemini-3-flash-preview: 0.50 text, 1.00 audio
    const usd = estimateCostUsd(
      { inputTokens: 1_000_000, inputAudioTokens: 400_000 },
      'gemini-3-flash-preview',
    );
    expect(usd).toBeCloseTo(0.6 * 0.5 + 0.4 * 1.0, 10);
  });

  it('uses a single rate for audio on gemini-4 models', () => {
    const a = estimateCostUsd({ inputTokens: 1000, inputAudioTokens: 1000 }, 'gemini-4-carbon');
    const b = estimateCostUsd({ inputTokens: 1000 }, 'gemini-4-carbon');
    expect(a).toBeCloseTo(b, 12);
    expect(a).toBeCloseTo((1000 * 4) / 1e6, 12);
  });

  it('prices the other gemini-4 models', () => {
    expect(estimateCostUsd({ inputTokens: 1e6, outputTokens: 1e6 }, 'gemini-4-carbon')).toBeCloseTo(
      24,
      8,
    );
    expect(
      estimateCostUsd({ inputTokens: 1e6, outputTokens: 1e6 }, 'gemini-4-hydrogen'),
    ).toBeCloseTo(9, 8);
  });

  it('prices batch calls at the batch rate', () => {
    expect(
      estimateCostUsd({ inputTokens: 1e6, outputTokens: 1e6 }, 'gemini-4-neon', { batch: true }),
    ).toBeCloseTo(1.5 + 7.5, 8);
    expect(() => estimateCostUsd({ inputTokens: 1 }, 'gemini-4-hydrogen', { batch: true })).toThrow(
      /batch/,
    );
  });

  it('applies the long-prompt multiplier on the pro model', () => {
    const short = estimateCostUsd({ inputTokens: 200_000 }, 'gemini-3.1-pro-preview');
    const long = estimateCostUsd({ inputTokens: 200_001 }, 'gemini-3.1-pro-preview');
    expect(long).toBeGreaterThan(short * 1.99);
    // Output above 200k bills at $18 (1.5x of $12), not 2x. Verified 2026-12-09.
    const longOut = estimateCostUsd(
      { inputTokens: 200_001, outputTokens: 1_000_000 },
      'gemini-3.1-pro-preview',
    );
    expect(longOut - long).toBeCloseTo(18, 6);
  });

  it('prices the embedding model with its batch rate', () => {
    expect(estimateCostUsd({ inputTokens: 1e6 }, 'gemini-embedding-001')).toBeCloseTo(0.15, 10);
    expect(
      estimateCostUsd({ inputTokens: 1e6 }, 'gemini-embedding-001', { batch: true }),
    ).toBeCloseTo(0.075, 10);
  });

  it('throws for unknown models instead of pricing at $0', () => {
    expect(() => estimateCostUsd({ inputTokens: 1 }, 'gemini-nope')).toThrow(
      UnknownModelPriceError,
    );
  });

  it('accepts the models/ prefix', () => {
    expect(estimateCostUsd({ inputTokens: 1e6 }, 'models/gemini-4-neon')).toBeCloseTo(3, 10);
  });

  it('has a priceVersion and prices every default model', () => {
    expect(PRICE_VERSION).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    for (const id of [
      'gemini-4-neon',
      'gemini-3-flash-preview',
      'gemini-3.1-flash-lite',
      'gemini-embedding-001',
    ]) {
      expect(PRICES[id]).toBeDefined();
    }
  });
});

describe('usageFromMetadata', () => {
  it('splits audio out of the prompt and keeps thinking separate', () => {
    const usage = usageFromMetadata(fixture as Parameters<typeof usageFromMetadata>[0]);
    expect(usage).toEqual({
      inputTokens: 1200,
      inputAudioTokens: 300,
      outputTokens: 400,
      thinkingTokens: 150,
      cachedTokens: 0,
    });
  });

  it('returns zeros when metadata is missing', () => {
    expect(usageFromMetadata(undefined).inputTokens).toBe(0);
  });
});
