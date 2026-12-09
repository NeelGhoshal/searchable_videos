import { recordCacheHit } from '../llm/cacheHit.js';
import { BudgetExceededError, BudgetGuardUnavailableError } from '../llm/budget.js';
import { generate, type GenerateResult, type LlmContext } from '../llm/generate.js';
import { redactSecrets } from '../llm/logger.js';
import { UnknownModelPriceError } from '../llm/pricing.js';
import type { GenerateRequest } from '../llm/types.js';
import {
  DescriptionInsert,
  type DescriptionRecord,
  type DescriptionStatus,
  type DescriptionStore,
} from '../schemas/description.js';
import type { VideoRecord } from '../schemas/video.js';
import { SCHEMA_VERSION, describeCacheKey, type CheckError } from '../schemas/videoDescription.js';
import { evaluateOutput, type Evaluation } from './evaluate.js';
import type { DescribePrompt } from './prompt.js';
import {
  buildDescribeRequest,
  durationSecOf,
  estimateDescribeInputTokens,
  repairContents,
  repairText,
} from './request.js';

export interface DescribeDeps {
  llm: LlmContext;
  descriptions: DescriptionStore;
  prompt: DescribePrompt;
  /** Requested model ID. A leading `models/` is stripped. */
  model: string;
  tenantId: string;
  /** Budget-accounting run id (a UUID); every ledger row of the run carries it. */
  runId: string;
  signal?: AbortSignal;
}

export interface DescribeVideoOptions {
  /** Make the new row the video's current description. False for the side-by-side run. */
  promote: boolean;
  /** Allow a cache miss to replace an existing current description. */
  forceReprocess: boolean;
  /** Input tokens for the budget reserve, for example a `countTokens` value. */
  estimatedInputTokens?: number;
}

export type DescribeStatus = DescriptionStatus | 'failed';

export interface DescribeOutcome {
  videoKey: string;
  videoId: string;
  status: DescribeStatus;
  /** Served from the DescriptionStore: no Gemini call. */
  cached: boolean;
  /** HTTP requests sent to Gemini (describe + repair), 0 for a cache hit. */
  calls: number;
  costUsd: number;
  /** Describe + repair wall clock, excluding queueing. */
  latencyMs: number;
  modelVersion: string | null;
  firstSchemaValid: boolean | null;
  firstChecksPassed: boolean | null;
  /** The stored row. Absent when the video failed. */
  record?: DescriptionRecord;
  error?: string;
}

export function normalizeModel(model: string): string {
  return model.startsWith('models/') ? model.slice('models/'.length) : model;
}

export function cacheKeyFor(
  deps: Pick<DescribeDeps, 'model' | 'prompt'>,
  video: Pick<VideoRecord, 'contentSha256'>,
): string {
  return describeCacheKey({
    contentSha256: video.contentSha256,
    model: normalizeModel(deps.model),
    promptVersion: deps.prompt.version,
    schemaVersion: SCHEMA_VERSION,
  });
}

const errorMessage = (err: unknown): string =>
  redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 500);

/** A refusal before send: nothing was billed and the call can be tried again later. */
function isBudgetRefusal(err: unknown): boolean {
  return (
    err instanceof BudgetExceededError ||
    err instanceof BudgetGuardUnavailableError ||
    err instanceof UnknownModelPriceError
  );
}

function failed(
  video: VideoRecord,
  error: string,
  partial: Partial<DescribeOutcome> = {},
): DescribeOutcome {
  return {
    videoKey: video.externalKey,
    videoId: video.id,
    status: 'failed',
    cached: false,
    calls: 0,
    costUsd: 0,
    latencyMs: 0,
    modelVersion: null,
    firstSchemaValid: null,
    firstChecksPassed: null,
    ...partial,
    error,
  };
}

/**
 * Describes one video. Never throws: a problem becomes a `failed` outcome and no
 * row is written, so one video cannot abort a batch.
 *
 * 1. Cache: a DescriptionStore row for (sha256, model, promptVersion,
 *    schemaVersion) is a hit, whatever its status. A hit makes no Gemini call
 *    and writes one `cache_hit` ledger row. The Files URI is not in the key.
 *    When promoting, a non-current hit is promoted (behind the step-2 guard;
 *    a refused hit writes no ledger row).
 * 2. Reprocessing: a miss on a video that already has a current description is
 *    refused when promoting, unless `forceReprocess`.
 * 3. One `describe` call; parse; `semanticChecks` (from C1).
 * 4. On any failure, exactly one `describe_repair` call with the identical
 *    prefix plus the failed output and the errors. Still failing, or the
 *    repair refused by the budget guard: `needs_review`.
 * 5. A first-call error or refusal, or a repair call that errors, is `failed`
 *    with no row. A transient error must not leave a row that the cache would
 *    then treat as final.
 */
export async function describeVideo(
  video: VideoRecord,
  deps: DescribeDeps,
  opts: DescribeVideoOptions,
): Promise<DescribeOutcome> {
  const { llm, descriptions, prompt, tenantId, runId, signal } = deps;
  const model = normalizeModel(deps.model);
  const cacheKey = cacheKeyFor(deps, video);
  try {
    signal?.throwIfAborted();

    // 1. Cache.
    let hit = await descriptions.findByCacheKey(tenantId, cacheKey);
    if (hit) {
      // A cached row saved with --no-promote becomes current on a promoting
      // run, behind the same reprocess guard as a miss (C3 amendment, P2.md).
      if (opts.promote && !hit.isCurrent) {
        if (!opts.forceReprocess) {
          const current = await descriptions.findCurrent(tenantId, video.id);
          if (current) {
            return failed(
              video,
              `refused: ${video.externalKey} already has a current description (${current.promptVersion}, ${current.model}); pass --force-reprocess to promote the cached ${hit.promptVersion} row`,
            );
          }
        }
        hit = await descriptions.promote(tenantId, hit.id);
      }
      await recordCacheHit(llm, {
        purpose: 'describe',
        model,
        modelVersion: hit.modelVersion,
        runId,
        tenantId,
        promptVersion: prompt.version,
        schemaVersion: SCHEMA_VERSION,
        requestHash: cacheKey,
        subjectRef: video.contentSha256,
      });
      return {
        videoKey: video.externalKey,
        videoId: video.id,
        status: hit.status,
        cached: true,
        calls: 0,
        costUsd: 0,
        latencyMs: 0,
        modelVersion: hit.modelVersion,
        firstSchemaValid: hit.firstSchemaValid,
        firstChecksPassed: hit.firstChecksPassed,
        record: hit,
      };
    }

    // 2. Reprocess guard.
    if (opts.promote && !opts.forceReprocess) {
      const current = await descriptions.findCurrent(tenantId, video.id);
      if (current) {
        return failed(
          video,
          `refused: ${video.externalKey} already has a current description (${current.promptVersion}, ${current.model}); pass --force-reprocess to replace it`,
        );
      }
    }

    // 3. First call.
    const durationSec = durationSecOf(video);
    const request = buildDescribeRequest({ model, prompt, video, durationSec });
    const baseTokens = opts.estimatedInputTokens ?? estimateDescribeInputTokens(durationSec);
    const callOpts = {
      runId,
      tenantId,
      promptVersion: prompt.version,
      schemaVersion: SCHEMA_VERSION,
      subjectRef: video.contentSha256,
      useCache: false,
      ...(signal ? { signal } : {}),
    } as const;

    let first: GenerateResult;
    try {
      first = await generate(llm, request, {
        ...callOpts,
        purpose: 'describe',
        estimatedInputTokens: baseTokens,
      });
    } catch (err) {
      return failed(video, errorMessage(err));
    }
    const firstEval = evaluateOutput(first.text, durationSec);

    let finalEval: Evaluation = firstEval;
    let repair: GenerateResult | null = null;
    let repairAttempted = false;
    let errors: CheckError[] = firstEval.errors;

    // 4. Repair.
    if (firstEval.errors.length > 0) {
      const repairRequest: GenerateRequest = {
        ...request,
        contents: repairContents(request.contents, first.text, firstEval.errors),
      };
      const extraTokens = Math.ceil(repairText(first.text, firstEval.errors).length / 4);
      try {
        repair = await generate(llm, repairRequest, {
          ...callOpts,
          purpose: 'describe_repair',
          estimatedInputTokens: baseTokens + extraTokens,
        });
        repairAttempted = true;
        finalEval = evaluateOutput(repair.text, durationSec);
        // `repaired` keeps the first attempt's errors; `needs_review` takes the final ones.
        if (finalEval.errors.length > 0) errors = finalEval.errors;
      } catch (err) {
        if (!isBudgetRefusal(err)) {
          return failed(video, `repair call failed: ${errorMessage(err)}`, {
            calls: first.attempts,
            costUsd: first.costUsd,
            latencyMs: first.latencyMs,
            modelVersion: first.modelVersion,
            firstSchemaValid: firstEval.schemaValid,
            firstChecksPassed: firstEval.checksPassed,
          });
        }
        // Refused before send: keep the first output and flag it.
        llm.logger.warn(
          { videoKey: video.externalKey, err: errorMessage(err) },
          'describe repair refused by the budget guard',
        );
      }
    }

    const status: DescriptionStatus =
      firstEval.errors.length === 0
        ? 'ok'
        : repair && finalEval.errors.length === 0
          ? 'repaired'
          : 'needs_review';
    const modelVersion = repair?.modelVersion ?? first.modelVersion;
    const costUsd = first.costUsd + (repair?.costUsd ?? 0);
    const latencyMs = first.latencyMs + (repair?.latencyMs ?? 0);
    const calls = first.attempts + (repair?.attempts ?? 0);

    const spent = {
      calls,
      costUsd,
      latencyMs,
      modelVersion,
      firstSchemaValid: firstEval.schemaValid,
      firstChecksPassed: firstEval.checksPassed,
    };
    // 5. Save (the store also replaces the video's aspects when promoting).
    try {
      const insert = DescriptionInsert.parse({
        tenantId,
        videoId: video.id,
        contentSha256: video.contentSha256,
        cacheKey,
        model,
        modelVersion,
        promptVersion: prompt.version,
        schemaVersion: SCHEMA_VERSION,
        status,
        description: finalEval.description,
        rawOutput: finalEval.description === null ? finalEval.text : null,
        checkErrors: errors,
        firstSchemaValid: firstEval.schemaValid,
        firstChecksPassed: firstEval.checksPassed,
        repairAttempted,
        costUsd,
        latencyMs: Math.round(latencyMs),
      });
      const record = await descriptions.save(insert, { promote: opts.promote });
      return {
        videoKey: video.externalKey,
        videoId: video.id,
        status,
        cached: false,
        ...spent,
        record,
      };
    } catch (err) {
      // The calls were paid for even though the row was not written.
      return failed(video, `could not save: ${errorMessage(err)}`, spent);
    }
  } catch (err) {
    return failed(video, errorMessage(err));
  }
}
