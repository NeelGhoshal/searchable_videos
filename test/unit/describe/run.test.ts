import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { InMemoryDescriptionStore } from '../../../src/describe/memoryStore.js';
import { parsePrompt } from '../../../src/describe/prompt.js';
import { formatEstimate } from '../../../src/describe/estimate.js';
import {
  DescribeBudgetError,
  DescribePreflightError,
  describeExitCode,
  formatDescribeSummary,
  percentile,
  remoteProblems,
  runDescribe,
  type DescribeRunDeps,
} from '../../../src/describe/run.js';
import { InMemoryVideoStore } from '../../../src/ingest/memoryStore.js';
import type { BudgetLimits } from '../../../src/llm/budget.js';
import type { RawGenerateResult } from '../../../src/llm/types.js';
import type { VideoRecord } from '../../../src/schemas/video.js';
import { httpError } from '../llm/helpers.js';
import {
  NOW,
  TENANT,
  fakeLlm,
  jsonOf,
  makeLlmCtx,
  makeVideo,
  rawOf,
  validDescription,
} from './helpers.js';

const PROMPT_V1 = parsePrompt('---\nversion: describe.v1\n---\nBody.');
const PROMPT_V2 = parsePrompt('---\nversion: describe.v2\n---\nBody 2.');
const GOOD = rawOf(jsonOf(validDescription()));

/** Seeds the video store with `n` videos (one per VideoRecord from makeVideo). */
async function setup(
  n: number,
  opts: {
    script?: Array<RawGenerateResult | Error>;
    limits?: BudgetLimits;
    tokens?: number;
    videoOver?: (i: number) => Partial<VideoRecord>;
    remoteOf?: (i: number) => VideoRecord['remote'];
  } = {},
) {
  const videos = new InMemoryVideoStore(() => new Date(NOW));
  const records: VideoRecord[] = [];
  for (let i = 1; i <= n; i++) {
    const base = makeVideo(i, opts.videoOver?.(i) ?? {});
    const v = await videos.upsert({
      tenantId: TENANT,
      externalKey: base.externalKey,
      sourceUrl: base.sourceUrl,
      contentSha256: base.contentSha256,
      bytes: base.bytes,
      durationMs: base.durationMs,
      width: base.width,
      height: base.height,
      mimeType: base.mimeType,
    });
    const remote = opts.remoteOf ? opts.remoteOf(i) : base.remote;
    if (remote) await videos.setRemote(TENANT, v.id, remote);
    records.push({ ...v, remote });
  }
  const client = fakeLlm(opts.script ?? [GOOD], opts.tokens);
  const { ctx, ledger } = makeLlmCtx(client, opts.limits);
  const descriptions = new InMemoryDescriptionStore({ videos });
  const deps: DescribeRunDeps = {
    llm: ctx,
    descriptions,
    prompt: PROMPT_V1,
    model: 'gemini-4-neon',
    tenantId: TENANT,
    runId: randomUUID(),
    videos,
    now: () => NOW,
  };
  return { client, ledger, descriptions, deps, records, videos };
}

const run = (deps: DescribeRunDeps, over: Partial<Parameters<typeof runDescribe>[1]> = {}) =>
  runDescribe(deps, { budgetRunUsd: 8, ...over });

describe('runDescribe', () => {
  it('describes every video and summarizes', async () => {
    const s = await setup(5);
    const res = await run(s.deps);
    expect(res.kind).toBe('run');
    if (res.kind !== 'run') return;
    expect(res.summary).toMatchObject({
      ok: 5,
      repaired: 0,
      needsReview: 0,
      failed: 0,
      cached: 0,
      calls: 5,
    });
    expect(res.summary.costUsd).toBeGreaterThan(0);
    expect(describeExitCode(res.summary)).toBe(0);
    expect(formatDescribeSummary(res.summary)).toMatch(
      /^describe: 5 ok, 0 repaired, 0 needs_review, 0 failed, cached=0, calls=5, \$\d+\.\d{4}, p95=\d+\.\ds, \d+\.\ds$/,
    );
    expect(await s.descriptions.listCurrent(TENANT)).toHaveLength(5);
  });

  it('a re-run makes 0 Gemini calls: every ledger row is a cache hit with 0 attempts', async () => {
    const s = await setup(6);
    await run(s.deps);
    const callsAfterFirst = s.client.calls.length;
    const rerun = { ...s.deps, runId: randomUUID() };
    const res = await run(rerun);
    expect(res.kind).toBe('run');
    if (res.kind !== 'run') return;
    expect(s.client.calls).toHaveLength(callsAfterFirst);
    expect(res.summary).toMatchObject({
      ok: 6,
      failed: 0,
      cached: 6,
      calls: 0,
      costUsd: 0,
      p95Sec: 0,
    });
    const rows = s.ledger.rows.filter((r) => r.call.runId === rerun.runId);
    expect(rows).toHaveLength(6);
    expect(
      rows.every((r) => r.call.cacheHit && r.call.attempts === 0 && r.call.costUsd === 0),
    ).toBe(true);
    // and countTokens was not called either
    expect(s.client.countCalls).toHaveLength(0);
  });

  it('one failed video does not abort the batch', async () => {
    // Calls are consumed in order; the 3rd call fails with a 400.
    const s = await setup(5, { script: [GOOD, GOOD, httpError(400), GOOD, GOOD] });
    const res = await run(s.deps, { concurrency: 1 });
    if (res.kind !== 'run') throw new Error('expected a run');
    expect(res.summary).toMatchObject({ ok: 4, failed: 1 });
    expect(describeExitCode(res.summary)).toBe(1);
    const failed = res.summary.outcomes.find((o) => o.status === 'failed');
    expect(failed?.error).toContain('HTTP 400');
    expect(await s.descriptions.listCurrent(TENANT)).toHaveLength(4);
  });

  it('needs_review counts separately and is not an error', async () => {
    const broken = rawOf(
      jsonOf({
        ...validDescription(),
        complaints: [{ text: 'x', aspect: 'battery', severity: 2, startSec: 3 }],
      }),
    );
    const s = await setup(2, { script: [broken, broken, GOOD] });
    const res = await run(s.deps, { concurrency: 1 });
    if (res.kind !== 'run') throw new Error('expected a run');
    expect(res.summary).toMatchObject({ ok: 1, needsReview: 1, failed: 0, calls: 3 });
    expect(describeExitCode(res.summary)).toBe(0);
  });

  it('runs at most 4 at a time', async () => {
    const s = await setup(12);
    let active = 0;
    let peak = 0;
    const inner = s.client.generateContent.bind(s.client);
    s.client.generateContent = async (req, signal) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return inner(req, signal);
    };
    await run(s.deps);
    expect(peak).toBeLessThanOrEqual(4);
    expect(peak).toBeGreaterThan(1);
  });

  it('--only selects keys, and an unknown key is an error before any call', async () => {
    const s = await setup(4);
    const res = await run(s.deps, { only: ['vid00000002', 'vid00000003'] });
    if (res.kind !== 'run') throw new Error('expected a run');
    expect(res.summary.outcomes.map((o) => o.videoKey)).toEqual(['vid00000002', 'vid00000003']);
    await expect(run(s.deps, { only: ['nope0000000'] })).rejects.toThrow(/unknown video key/);
  });

  it('--no-promote requires --only', async () => {
    const s = await setup(2);
    await expect(run(s.deps, { promote: false })).rejects.toThrow(/--no-promote requires --only/);
    const res = await run(s.deps, { promote: false, only: ['vid00000001'] });
    if (res.kind !== 'run') throw new Error('expected a run');
    expect((await s.descriptions.listCurrent(TENANT)).length).toBe(0);
  });
});

describe('runDescribe: dry run', () => {
  it('counts tokens per video, prices them and makes no generate call', async () => {
    const s = await setup(3, { tokens: 10_000 });
    const lines: string[] = [];
    const res = await run(s.deps, { dryRun: true, log: (l) => lines.push(l) });
    expect(res.kind).toBe('dry-run');
    if (res.kind !== 'dry-run') return;
    const e = res.estimate;
    expect(s.client.calls).toHaveLength(0);
    expect(s.client.countCalls).toHaveLength(3);
    expect(e.inputTokens).toBe(30_000);
    // neon: $3 in / $15 out per 1M. Expected: 4000 out per video; upper: 8192.
    expect(e.expectedUsd).toBeCloseTo((3 * (10_000 * 3 + 4000 * 15)) / 1_000_000, 9);
    expect(e.upperUsd).toBeCloseTo((3 * (10_000 * 3 + 8192 * 15)) / 1_000_000, 9);
    expect(e.overBudget).toBe(false);
    expect(e.uncounted).toBe(0);
    expect(formatEstimate(e)).toContain('BUDGET_RUN_USD $8: ok');
    expect(lines.join('\n')).toContain('3 videos on gemini-4-neon');
    // the count_tokens calls are in the ledger at $0
    const counts = s.ledger.rows.filter((r) => r.call.purpose === 'count_tokens');
    expect(counts).toHaveLength(3);
    expect(counts.every((r) => r.call.costUsd === 0)).toBe(true);
    // the counted contents carry the prompt, the schema and the video
    const contents = s.client.countCalls[0] as Array<Record<string, unknown>>;
    expect(contents[0]?.text).toContain('Body.');
    expect(contents[0]?.text).toContain('"additionalProperties"');
    expect(contents[1]).toHaveProperty('fileData');
  });

  it('reports over budget when the upper bound exceeds BUDGET_RUN_USD', async () => {
    const s = await setup(3, { tokens: 10_000 });
    const res = await run(s.deps, { dryRun: true, budgetRunUsd: 0.3 });
    if (res.kind !== 'dry-run') throw new Error('expected a dry run');
    expect(res.estimate.overBudget).toBe(true);
    expect(formatEstimate(res.estimate)).toContain('OVER BUDGET');
  });

  it('prices only the videos that would call Gemini', async () => {
    const s = await setup(4);
    await run(s.deps, { only: ['vid00000001', 'vid00000002'] });
    const res = await run(s.deps, { dryRun: true });
    if (res.kind !== 'dry-run') throw new Error('expected a dry run');
    expect(res.estimate.videos.map((v) => v.videoKey)).toEqual(['vid00000003', 'vid00000004']);
  });

  it('falls back to the rule of thumb when countTokens fails, and says so', async () => {
    const s = await setup(2);
    s.client.countTokens = () => Promise.reject(httpError(400));
    const res = await run(s.deps, { dryRun: true });
    if (res.kind !== 'dry-run') throw new Error('expected a dry run');
    expect(res.estimate.uncounted).toBe(2);
    expect(res.estimate.inputTokens).toBe(2 * (3000 + 100 * 100));
    expect(formatEstimate(res.estimate)).toContain('countTokens failed');
  });
});

describe('runDescribe: reprocessing and preflight', () => {
  it('refuses to replace current descriptions without --force-reprocess, and spends nothing', async () => {
    const s = await setup(2);
    await run(s.deps);
    const calls = s.client.calls.length;
    const res = await run({ ...s.deps, prompt: PROMPT_V2 });
    if (res.kind !== 'run') throw new Error('expected a run');
    expect(res.summary).toMatchObject({ failed: 2, ok: 0 });
    expect(s.client.calls).toHaveLength(calls);
  });

  it('--force-reprocess prints the estimate first and then replaces the current rows', async () => {
    const s = await setup(2);
    await run(s.deps);
    const lines: string[] = [];
    const res = await run(
      { ...s.deps, prompt: PROMPT_V2 },
      { forceReprocess: true, log: (l) => lines.push(l) },
    );
    if (res.kind !== 'run') throw new Error('expected a run');
    expect(res.summary).toMatchObject({ ok: 2, failed: 0 });
    expect(res.estimate).not.toBeNull();
    expect(lines.join('\n')).toContain('describe dry-run: 2 videos');
    const current = await s.descriptions.listCurrent(TENANT);
    expect(current.every((r) => r.promptVersion === 'describe.v2')).toBe(true);
  });

  it('--force-reprocess aborts before any call when the upper bound exceeds the budget', async () => {
    const s = await setup(2, { tokens: 10_000 });
    await run(s.deps);
    const calls = s.client.calls.length;
    await expect(
      run({ ...s.deps, prompt: PROMPT_V2 }, { forceReprocess: true, budgetRunUsd: 0.1 }),
    ).rejects.toThrow(DescribeBudgetError);
    expect(s.client.calls).toHaveLength(calls);
  });

  it('refuses to start when a target upload expires within an hour, or is missing', async () => {
    const soon = new Date(NOW + 30 * 60_000);
    const s = await setup(3, {
      remoteOf: (i) =>
        i === 1
          ? {
              backend: 'gemini_files',
              name: 'files/a',
              uri: 'https://x.test/files/a',
              expiresAt: soon,
            }
          : i === 2
            ? null
            : makeVideo(3).remote,
    });
    const err = await run(s.deps).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DescribePreflightError);
    expect((err as DescribePreflightError).problems).toHaveLength(2);
    expect(s.client.calls).toHaveLength(0);
  });

  it('does not check expiry for videos that are already cached', async () => {
    const s = await setup(2);
    await run(s.deps);
    // Time passes: every upload now expires within the hour.
    const later = { ...s.deps, now: () => NOW + 40 * 3600_000 };
    const res = await run(later);
    if (res.kind !== 'run') throw new Error('expected a run');
    expect(res.summary).toMatchObject({ cached: 2, failed: 0 });
  });

  it('remoteProblems: a YouTube-URL row never expires', () => {
    const yt = makeVideo(
      1,
      {},
      {
        backend: 'youtube_url',
        name: null,
        uri: 'https://www.youtube.com/watch?v=vid00000001',
        expiresAt: null,
      },
    );
    expect(remoteProblems([yt], NOW + 1e12)).toEqual([]);
    const edge = makeVideo(
      2,
      {},
      {
        backend: 'gemini_files',
        name: 'files/z',
        uri: 'https://x.test/z',
        expiresAt: new Date(NOW + 3600_000),
      },
    );
    expect(remoteProblems([edge], NOW)).toEqual([]);
    expect(remoteProblems([edge], NOW + 1)).toHaveLength(1);
  });
});

describe('percentile', () => {
  it('is nearest-rank', () => {
    expect(percentile([], 0.95)).toBe(0);
    expect(percentile([5], 0.95)).toBe(5);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.95)).toBe(10);
    expect(
      percentile(
        Array.from({ length: 30 }, (_, i) => i + 1),
        0.95,
      ),
    ).toBe(29);
    expect(percentile([3, 1, 2], 0.5)).toBe(2);
  });
});
