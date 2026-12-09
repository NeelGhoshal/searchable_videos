import pLimit from 'p-limit';
import { countTokens } from '../llm/generate.js';
import type { LlmContext } from '../llm/generate.js';
import { redactSecrets } from '../llm/logger.js';
import { estimateCostUsd } from '../llm/pricing.js';
import { servingSchema } from '../llm/servingSchema.js';
import type { VideoRecord } from '../schemas/video.js';
import { videoDescriptionJsonSchema } from '../schemas/videoDescription.js';
import { normalizeModel } from './describeVideo.js';
import type { DescribePrompt } from './prompt.js';
import {
  DESCRIBE_MAX_OUTPUT_TOKENS,
  EXPECTED_OUTPUT_TOKENS,
  durationSecOf,
  estimateDescribeInputTokens,
  variableText,
  videoPart,
} from './request.js';

export interface VideoEstimate {
  videoKey: string;
  durationSec: number;
  inputTokens: number;
  /** False when `countTokens` failed and the rule-of-thumb estimate was used. */
  counted: boolean;
  /** With 4k output + thinking tokens. */
  expectedUsd: number;
  /** With `maxOutputTokens` output. */
  upperUsd: number;
  error?: string;
}

export interface DescribeEstimate {
  model: string;
  videos: VideoEstimate[];
  inputTokens: number;
  expectedUsd: number;
  upperUsd: number;
  budgetRunUsd: number;
  /** The upper bound is over the run budget. */
  overBudget: boolean;
  /** Videos priced by the rule of thumb because `countTokens` failed. */
  uncounted: number;
}

export interface EstimateDeps {
  llm: LlmContext;
  prompt: DescribePrompt;
  model: string;
  runId: string;
  signal?: AbortSignal;
}

/**
 * Dry run: one `countTokens` per video, the same prompt, schema and video as the
 * real request (the system prompt and schema are counted as text, which is an
 * approximation). Free, and each call is a `count_tokens` ledger row. The
 * expected cost assumes 4k output tokens per video, the upper bound
 * `maxOutputTokens`. One failed count never stops the others.
 */
export async function estimateDescribe(
  deps: EstimateDeps,
  videos: readonly VideoRecord[],
  opts: { budgetRunUsd: number; concurrency?: number },
): Promise<DescribeEstimate> {
  const model = normalizeModel(deps.model);
  const preamble = `${deps.prompt.text}\n\nResponse schema:\n${JSON.stringify(servingSchema(videoDescriptionJsonSchema()))}`;
  const limit = pLimit(opts.concurrency ?? 4);

  const items = await Promise.all(
    videos.map((video) =>
      limit(async (): Promise<VideoEstimate> => {
        const durationSec = durationSecOf(video);
        let inputTokens = estimateDescribeInputTokens(durationSec);
        let counted = false;
        let error: string | undefined;
        try {
          deps.signal?.throwIfAborted();
          inputTokens = await countTokens(
            deps.llm,
            model,
            [{ text: preamble }, videoPart(video), { text: variableText(durationSec) }],
            {
              runId: deps.runId,
              subjectRef: video.contentSha256,
              ...(deps.signal ? { signal: deps.signal } : {}),
            },
          );
          counted = true;
        } catch (err) {
          if (deps.signal?.aborted) throw err;
          error = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300);
        }
        return {
          videoKey: video.externalKey,
          durationSec,
          inputTokens,
          counted,
          expectedUsd: estimateCostUsd(
            { inputTokens, outputTokens: EXPECTED_OUTPUT_TOKENS },
            model,
          ),
          upperUsd: estimateCostUsd(
            { inputTokens, outputTokens: DESCRIBE_MAX_OUTPUT_TOKENS },
            model,
          ),
          ...(error === undefined ? {} : { error }),
        };
      }),
    ),
  );

  const sum = (pick: (v: VideoEstimate) => number): number =>
    items.reduce((total, v) => total + pick(v), 0);
  const upperUsd = sum((v) => v.upperUsd);
  return {
    model,
    videos: items,
    inputTokens: sum((v) => v.inputTokens),
    expectedUsd: sum((v) => v.expectedUsd),
    upperUsd,
    budgetRunUsd: opts.budgetRunUsd,
    overBudget: upperUsd > opts.budgetRunUsd,
    uncounted: items.filter((v) => !v.counted).length,
  };
}

export function formatEstimate(e: DescribeEstimate): string {
  const lines = [
    `describe dry-run: ${e.videos.length} videos on ${e.model}, ${e.inputTokens} input tokens` +
      (e.uncounted > 0 ? ` (${e.uncounted} not counted, estimated)` : ''),
    `  expected $${e.expectedUsd.toFixed(4)} (4k output per video), upper bound $${e.upperUsd.toFixed(4)} (${DESCRIBE_MAX_OUTPUT_TOKENS} output per video)`,
    `  BUDGET_RUN_USD $${e.budgetRunUsd}: ${e.overBudget ? 'OVER BUDGET' : 'ok'}`,
  ];
  for (const v of e.videos) {
    if (v.error !== undefined) lines.push(`  WARN ${v.videoKey}: countTokens failed: ${v.error}`);
  }
  return lines.join('\n');
}
