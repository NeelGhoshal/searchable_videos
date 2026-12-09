import { describe, expect, it } from 'vitest';
import { config } from '../../../src/config.js';
import { createLlmContext, generate } from '../../../src/llm/generate.js';
import { openLiveLedger } from '../ledger.js';

// Real network call. Runs only when LIVE=1 (pnpm test:live sets it).
describe.skipIf(process.env.LIVE !== '1')('live Gemini smoke', () => {
  it('makes one real call through src/llm and records it', async () => {
    try {
      process.loadEnvFile();
    } catch {
      // no .env: rely on the process environment
    }
    const env = config();
    const recorded = await openLiveLedger();
    const ctx = createLlmContext(env, recorded.ledger);
    const ledger = recorded.memory;
    const res = await generate(
      ctx,
      {
        model: env.MODEL_DESCRIBE,
        contents: 'Reply with exactly one word: ok',
        maxOutputTokens: 256,
        thinkingLevel: 'low',
      },
      { purpose: 'smoke', subjectRef: 'live-test' },
    );
    expect(res.text.length).toBeGreaterThan(0);
    expect(res.usage.inputTokens).toBeGreaterThan(0);
    expect(res.costUsd).toBeGreaterThan(0);
    expect(ledger.rows).toHaveLength(1);
    expect(ledger.rows[0]?.call).toMatchObject({ purpose: 'smoke', status: 'ok' });
    await recorded.close();
  });
});
