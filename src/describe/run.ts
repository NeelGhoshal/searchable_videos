import pLimit from 'p-limit';
import type { VideoRecord, VideoStore } from '../schemas/video.js';
import {
  cacheKeyFor,
  describeVideo,
  type DescribeDeps,
  type DescribeOutcome,
} from './describeVideo.js';
import { estimateDescribe, formatEstimate, type DescribeEstimate } from './estimate.js';

export const DEFAULT_DESCRIBE_CONCURRENCY = 4;
/** Describe refuses to start when a target's Files API upload expires within this. */
export const REMOTE_MIN_REMAINING_MS = 60 * 60 * 1000;

export class DescribePreflightError extends Error {
  constructor(readonly problems: string[]) {
    super(`describe refused to start:\n${problems.map((p) => `  ${p}`).join('\n')}`);
    this.name = 'DescribePreflightError';
  }
}

export class DescribeBudgetError extends Error {
  constructor(readonly estimate: DescribeEstimate) {
    super(
      `--force-reprocess aborted: the upper-bound estimate $${estimate.upperUsd.toFixed(4)} exceeds BUDGET_RUN_USD $${estimate.budgetRunUsd}`,
    );
    this.name = 'DescribeBudgetError';
  }
}

/** Videos whose remote file is missing or expires within an hour. YouTube-URL rows do not expire. */
export function remoteProblems(videos: readonly VideoRecord[], nowMs: number): string[] {
  const problems: string[] = [];
  for (const v of videos) {
    if (v.remote === null) {
      problems.push(`${v.externalKey}: no remote file (run pnpm ingest)`);
    } else if (
      v.remote.backend === 'gemini_files' &&
      (v.remote.expiresAt === null ||
        v.remote.expiresAt.getTime() < nowMs + REMOTE_MIN_REMAINING_MS)
    ) {
      problems.push(
        `${v.externalKey}: Files API upload expires ${v.remote.expiresAt?.toISOString() ?? 'at an unknown time'} (run pnpm ingest)`,
      );
    }
  }
  return problems;
}

export interface DescribeSummary {
  /** Final row status, cache hits included, so ok + repaired + needsReview + failed = videos. */
  ok: number;
  repaired: number;
  needsReview: number;
  failed: number;
  /** Subset of the above served from the DescriptionStore with no Gemini call. */
  cached: number;
  /** HTTP requests sent to Gemini. */
  calls: number;
  costUsd: number;
  /** Nearest-rank p95 of describe + repair latency over the videos that made calls. */
  p95Sec: number;
  seconds: number;
  outcomes: DescribeOutcome[];
}

/** Nearest-rank percentile of `values`, or 0 when empty. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))] ?? 0;
}

export function summarize(outcomes: DescribeOutcome[], seconds: number): DescribeSummary {
  const count = (s: DescribeOutcome['status']): number =>
    outcomes.filter((o) => o.status === s).length;
  const latencies = outcomes
    .filter((o) => !o.cached && o.record !== undefined)
    .map((o) => o.latencyMs);
  return {
    ok: count('ok'),
    repaired: count('repaired'),
    needsReview: count('needs_review'),
    failed: count('failed'),
    cached: outcomes.filter((o) => o.cached).length,
    calls: outcomes.reduce((n, o) => n + o.calls, 0),
    costUsd: outcomes.reduce((n, o) => n + o.costUsd, 0),
    p95Sec: percentile(latencies, 0.95) / 1000,
    seconds,
    outcomes,
  };
}

export function formatDescribeSummary(s: DescribeSummary): string {
  return `describe: ${s.ok} ok, ${s.repaired} repaired, ${s.needsReview} needs_review, ${s.failed} failed, cached=${s.cached}, calls=${s.calls}, $${s.costUsd.toFixed(4)}, p95=${s.p95Sec.toFixed(1)}s, ${s.seconds.toFixed(1)}s`;
}

/** Exit code: 1 when any video failed (needs_review is flagged, not failed). */
export const describeExitCode = (s: DescribeSummary): number => (s.failed > 0 ? 1 : 0);

export interface DescribeRunDeps extends DescribeDeps {
  videos: VideoStore;
  now?: () => number;
}

export interface DescribeRunOptions {
  /** Video keys to describe. Default: every video of the tenant. */
  only?: string[];
  /** Default true. False needs `only` (the side-by-side run). */
  promote?: boolean;
  forceReprocess?: boolean;
  dryRun?: boolean;
  /** `BUDGET_RUN_USD`, for the dry-run verdict. */
  budgetRunUsd: number;
  concurrency?: number;
  log?: (line: string) => void;
}

export type DescribeRunResult =
  | { kind: 'dry-run'; estimate: DescribeEstimate }
  | { kind: 'run'; summary: DescribeSummary; estimate: DescribeEstimate | null };

/**
 * One describe run: select the videos, find the cache misses, refuse to start
 * on an expiring upload, then either estimate (`dryRun`) or describe with
 * p-limit(4). One failed video never aborts the batch.
 */
export async function runDescribe(
  deps: DescribeRunDeps,
  opts: DescribeRunOptions,
): Promise<DescribeRunResult> {
  const now = deps.now ?? Date.now;
  const log = opts.log ?? (() => undefined);
  const promote = opts.promote ?? true;
  const only = opts.only ? [...new Set(opts.only)] : undefined;
  if (!promote && (only === undefined || only.length === 0)) {
    throw new Error('--no-promote requires --only');
  }

  const all = await deps.videos.list(deps.tenantId);
  let targets = all;
  if (only !== undefined) {
    const byKey = new Map(all.map((v) => [v.externalKey, v]));
    const unknown = only.filter((k) => !byKey.has(k));
    if (unknown.length > 0) throw new Error(`unknown video key(s): ${unknown.join(', ')}`);
    targets = only.map((k) => byKey.get(k)).filter((v): v is VideoRecord => v !== undefined);
  }
  if (targets.length === 0) throw new Error('no videos to describe (run pnpm ingest first)');

  // Only the cache misses will call Gemini, so only they need a live upload.
  const misses: VideoRecord[] = [];
  for (const v of targets) {
    const hit = await deps.descriptions.findByCacheKey(deps.tenantId, cacheKeyFor(deps, v));
    if (!hit) misses.push(v);
  }
  const problems = remoteProblems(misses, now());
  if (problems.length > 0) throw new DescribePreflightError(problems);

  const estimateDeps = {
    llm: deps.llm,
    prompt: deps.prompt,
    model: deps.model,
    runId: deps.runId,
    ...(deps.signal ? { signal: deps.signal } : {}),
  };
  const estimateOpts = {
    budgetRunUsd: opts.budgetRunUsd,
    ...(opts.concurrency === undefined ? {} : { concurrency: opts.concurrency }),
  };

  if (opts.dryRun === true) {
    const estimate = await estimateDescribe(estimateDeps, misses, estimateOpts);
    log(`${formatEstimate(estimate)}\n  ${targets.length - misses.length} cached, no call`);
    return { kind: 'dry-run', estimate };
  }

  let estimate: DescribeEstimate | null = null;
  if (opts.forceReprocess === true && promote && misses.length > 0) {
    estimate = await estimateDescribe(estimateDeps, misses, estimateOpts);
    log(formatEstimate(estimate));
    if (estimate.overBudget) throw new DescribeBudgetError(estimate);
  }

  const started = now();
  const limit = pLimit(opts.concurrency ?? DEFAULT_DESCRIBE_CONCURRENCY);
  const countedTokens = new Map(estimate?.videos.map((v) => [v.videoKey, v.inputTokens]));
  const outcomes = await Promise.all(
    targets.map((video) =>
      limit(() => {
        const tokens = countedTokens.get(video.externalKey);
        return describeVideo(video, deps, {
          promote,
          forceReprocess: opts.forceReprocess === true,
          ...(tokens === undefined ? {} : { estimatedInputTokens: tokens }),
        });
      }),
    ),
  );
  return {
    kind: 'run',
    summary: summarize(outcomes, (now() - started) / 1000),
    estimate,
  };
}
