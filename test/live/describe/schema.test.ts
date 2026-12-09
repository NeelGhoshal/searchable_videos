import { appendFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { config } from '../../../src/config.js';
import { loadDescribePrompt } from '../../../src/describe/prompt.js';
import { DESCRIBE_MAX_OUTPUT_TOKENS } from '../../../src/describe/request.js';
import { createLlmContext, generate } from '../../../src/llm/generate.js';
import { servingSchema } from '../../../src/llm/servingSchema.js';
import {
  SCHEMA_VERSION,
  VideoDescription,
  videoDescriptionJsonSchema,
} from '../../../src/schemas/videoDescription.js';
import { openLiveLedger, type LiveLedger } from '../ledger.js';

/**
 * Live schema acceptance (docs/gates/P2.md T5 step 2). Real network calls; runs
 * only when LIVE=1 (`pnpm test:live` sets it). It sends the real
 * `responseJsonSchema` (relaxed by `servingSchema`) with a short text-only input, so it costs a few cents per
 * model, and checks that each model ACCEPTS the schema (no 400) and answers
 * with a JSON object that has every schema property. It does not grade quality.
 * Whether the output also passes zod is printed, not asserted: a text-only
 * request has no video to ground a 300-character summary.
 */
const TRANSCRIPT = [
  'Here is the transcript of a 60 second video.',
  'Host: Today I am reviewing the Acme Buds Pro earbuds, which cost 249 dollars.',
  'Host: The sound is warm and detailed and the battery lasts a full week. At second 20 I show the battery test.',
  'Host: My main complaint is the price. At 249 dollars they cost more than rivals with similar sound. I also find the case scratches easily.',
  'Host: Verdict: buy them only on sale. I give them 7 out of 10.',
].join('\n');

const live = process.env.LIVE === '1';

function liveEnv() {
  try {
    process.loadEnvFile();
  } catch {
    // no .env: rely on the process environment
  }
  return config();
}

const models = live
  ? (() => {
      const env = liveEnv();
      return [...new Set([env.MODEL_DESCRIBE, env.MODEL_GOLD, env.MODEL_DESCRIBE_FALLBACK])];
    })()
  : [];

describe.skipIf(!live)('live describe schema acceptance', () => {
  // The Pg ledger when DATABASE_URL is set (rule 3); see test/live/ledger.ts.
  let recorded: LiveLedger;
  beforeAll(async () => {
    liveEnv();
    recorded = await openLiveLedger();
  });
  afterAll(async () => {
    await recorded.close();
  });

  it.each(models)('%s accepts the VideoDescription schema', async (model) => {
    const env = liveEnv();
    const prompt = await loadDescribePrompt();
    const ctx = createLlmContext(env, recorded.ledger);
    const schema = videoDescriptionJsonSchema();

    const res = await generate(
      ctx,
      {
        model,
        systemInstruction: prompt.text,
        contents: [
          {
            text: `${TRANSCRIPT}\n\nDescribe this video. It is 60 seconds long, so durationSec is 60.`,
          },
        ],
        responseMimeType: 'application/json',
        responseJsonSchema: servingSchema(schema),
        thinkingLevel: 'low',
        maxOutputTokens: DESCRIBE_MAX_OUTPUT_TOKENS,
      },
      {
        purpose: 'describe',
        promptVersion: prompt.version,
        schemaVersion: SCHEMA_VERSION,
        subjectRef: 'live-schema-test',
        useCache: false,
      },
    );

    const rows = recorded.memory.rows.filter((r) => r.call.model === model);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.call).toMatchObject({ status: 'ok', model, purpose: 'describe' });
    expect(res.finishReason).toBe('STOP');

    const parsed: unknown = JSON.parse(res.text);
    expect(parsed).toBeTypeOf('object');
    expect(Object.keys(parsed as object).sort()).toEqual([...(schema.required as string[])].sort());

    const zod = VideoDescription.safeParse(parsed);
    const verdict = zod.success ? 'valid' : zod.error.issues.map((i) => i.path.join('.')).join(',');
    const line = `live schema ${model}: modelVersion=${res.modelVersion ?? 'null'} in=${res.usage.inputTokens} out=${res.usage.outputTokens} thinking=${res.usage.thinkingTokens} $${res.costUsd.toFixed(4)} zod=${verdict}`;
    console.log(line);
    // Vitest may not show console output: LIVE_REPORT=<file> keeps the result lines.
    const report = process.env.LIVE_REPORT;
    if (report) appendFileSync(report, `${line}\n`);
  });
});
