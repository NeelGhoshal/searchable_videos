import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  cacheKeyFor,
  describeVideo,
  type DescribeDeps,
  type DescribeVideoOptions,
} from '../../../src/describe/describeVideo.js';
import { InMemoryDescriptionStore } from '../../../src/describe/memoryStore.js';
import { parsePrompt } from '../../../src/describe/prompt.js';
import {
  DESCRIBE_MAX_OUTPUT_TOKENS,
  mediaResolutionFor,
  repairText,
} from '../../../src/describe/request.js';
import { httpError } from '../llm/helpers.js';
import {
  makeLlmCtx,
  fakeLlm,
  jsonOf,
  makeVideo,
  rawOf,
  validDescription,
  TENANT,
} from './helpers.js';
import type { BudgetLimits } from '../../../src/llm/budget.js';
import type { VideoRecord } from '../../../src/schemas/video.js';
import type { VideoDescription } from '../../../src/schemas/videoDescription.js';

const PROMPT_V1 = parsePrompt('---\nversion: describe.v1\n---\nSystem prompt body.');
const PROMPT_V2 = parsePrompt('---\nversion: describe.v2\n---\nSystem prompt body, revised.');
const PROMOTE: DescribeVideoOptions = { promote: true, forceReprocess: false };

function setup(
  script: Parameters<typeof fakeLlm>[0],
  over: { limits?: BudgetLimits; prompt?: DescribeDeps['prompt']; model?: string } = {},
) {
  const client = fakeLlm(script);
  const { ctx, ledger } = makeLlmCtx(client, over.limits);
  const descriptions = new InMemoryDescriptionStore();
  const deps: DescribeDeps = {
    llm: ctx,
    descriptions,
    prompt: over.prompt ?? PROMPT_V1,
    model: over.model ?? 'gemini-4-neon',
    tenantId: TENANT,
    runId: randomUUID(),
  };
  return { client, ledger, descriptions, deps };
}

const purposes = (ledger: { rows: Array<{ call: { purpose: string } }> }): string[] =>
  ledger.rows.map((r) => r.call.purpose);

/** A description whose only problem is S5: a battery complaint with a positive battery aspect. */
function s5Broken(): VideoDescription {
  const d = validDescription();
  return {
    ...d,
    complaints: [
      ...d.complaints,
      { text: 'Battery dies fast.', aspect: 'battery', severity: 3, startSec: 61 },
    ],
  };
}

describe('describeVideo: the happy path', () => {
  it('makes one call, stores an ok row and fills the aspects', async () => {
    const s = setup([rawOf(jsonOf(validDescription()))]);
    const video = makeVideo(1);
    const out = await describeVideo(video, s.deps, PROMOTE);
    expect(out).toMatchObject({
      status: 'ok',
      cached: false,
      calls: 1,
      firstSchemaValid: true,
      firstChecksPassed: true,
      modelVersion: 'gemini-4-neon-001',
    });
    expect(out.costUsd).toBeGreaterThan(0);
    expect(out.record).toMatchObject({
      status: 'ok',
      valid: true,
      isCurrent: true,
      repairAttempted: false,
      checkErrors: [],
      promptVersion: 'describe.v1',
      schemaVersion: '1',
      model: 'gemini-4-neon',
      cacheKey: cacheKeyFor(s.deps, video),
    });
    expect(s.descriptions.aspectsOf(video.id).map((a) => a.aspect)).toEqual([
      'price',
      'battery',
      'sound',
    ]);
    expect(purposes(s.ledger)).toEqual(['describe']);
    expect(s.ledger.rows[0]?.call).toMatchObject({
      status: 'ok',
      promptVersion: 'describe.v1',
      schemaVersion: '1',
      subjectRef: video.contentSha256,
      tenantId: TENANT,
      cacheHit: false,
    });
  });

  it('sends the contract request: prompt, schema, video, variable text', async () => {
    const s = setup([rawOf(jsonOf(validDescription()))]);
    const video = makeVideo(1);
    await describeVideo(video, s.deps, PROMOTE);
    const req = s.client.calls[0];
    expect(req).toMatchObject({
      model: 'gemini-4-neon',
      systemInstruction: 'System prompt body.',
      responseMimeType: 'application/json',
      thinkingLevel: 'low',
      maxOutputTokens: DESCRIBE_MAX_OUTPUT_TOKENS,
    });
    expect(DESCRIBE_MAX_OUTPUT_TOKENS).toBe(8192);
    expect((req?.responseJsonSchema as { type: string }).type).toBe('object');
    const parts = req?.contents as Array<Record<string, unknown>>;
    expect(parts).toHaveLength(2);
    expect(parts[0]).toEqual({
      fileData: { fileUri: video.remote?.uri, mimeType: 'video/mp4' },
    });
    expect(parts[1]?.text).toMatch(/100 seconds/);
  });

  it('overwrites the model durationSec with the probed one', async () => {
    const s = setup([rawOf(jsonOf(validDescription({ durationSec: 90 })))]);
    const out = await describeVideo(makeVideo(1), s.deps, PROMOTE);
    expect(out.status).toBe('ok');
    expect(out.record?.description?.durationSec).toBe(100);
  });

  it('uses the YouTube URL without a mime type when ingest fell back to it', async () => {
    const s = setup([rawOf(jsonOf(validDescription()))]);
    const url = 'https://www.youtube.com/watch?v=vid00000001';
    const video = makeVideo(
      1,
      {},
      { backend: 'youtube_url', name: null, uri: url, expiresAt: null },
    );
    await describeVideo(video, s.deps, PROMOTE);
    expect((s.client.calls[0]?.contents as unknown[])[0]).toEqual({ fileData: { fileUri: url } });
  });
});

describe('describeVideo: mediaResolution rule', () => {
  it('is low only above 120s', () => {
    expect(mediaResolutionFor(30)).toBeUndefined();
    expect(mediaResolutionFor(120)).toBeUndefined();
    expect(mediaResolutionFor(121)).toBe('low');
    expect(mediaResolutionFor(240)).toBe('low');
  });

  it('is applied to the request by duration, and repair calls keep it', async () => {
    for (const [ms, expected] of [
      [120_000, undefined],
      [120_001, 'low'],
    ] as const) {
      const sec = Math.ceil(ms / 1000);
      const bad = { ...s5Broken(), durationSec: sec };
      const s = setup([rawOf(jsonOf(bad)), rawOf(jsonOf(validDescription({ durationSec: sec })))]);
      const video = makeVideo(1, { durationMs: ms });
      const out = await describeVideo(video, s.deps, PROMOTE);
      expect(out.status).toBe('repaired');
      expect(s.client.calls).toHaveLength(2);
      for (const req of s.client.calls) expect(req.mediaResolution).toBe(expected);
      expect('mediaResolution' in (s.client.calls[0] ?? {})).toBe(expected !== undefined);
    }
  });
});

describe('describeVideo: the repair path', () => {
  it('repairs a semantic failure with one extra call on the identical prefix', async () => {
    const broken = s5Broken();
    const s = setup([rawOf(jsonOf(broken)), rawOf(jsonOf(validDescription()))]);
    const video = makeVideo(1);
    const out = await describeVideo(video, s.deps, PROMOTE);
    expect(out).toMatchObject({
      status: 'repaired',
      calls: 2,
      firstSchemaValid: true,
      firstChecksPassed: false,
    });
    expect(out.record).toMatchObject({ status: 'repaired', repairAttempted: true, valid: true });
    // checkErrors holds the first attempt's errors
    expect(out.record?.checkErrors).toEqual([
      expect.objectContaining({ code: 'S5', path: 'complaints[1].aspect' }),
    ]);
    expect(purposes(s.ledger)).toEqual(['describe', 'describe_repair']);
    expect(out.costUsd).toBeCloseTo(
      s.ledger.rows.reduce((n, r) => n + r.call.costUsd, 0),
      9,
    );

    const [first, second] = s.client.calls;
    expect(second?.systemInstruction).toBe(first?.systemInstruction);
    expect(second?.responseJsonSchema).toEqual(first?.responseJsonSchema);
    const base = first?.contents as unknown[];
    const repaired = second?.contents as Array<{ text?: string }>;
    expect(repaired.slice(0, base.length)).toEqual(base);
    expect(repaired).toHaveLength(base.length + 1);
    expect(repaired.at(-1)?.text).toContain(jsonOf(broken));
    expect(repaired.at(-1)?.text).toContain('[S5] complaints[1].aspect');
    expect(repaired.at(-1)?.text).toBe(repairText(jsonOf(broken), out.record?.checkErrors ?? []));
  });

  it('repairs an output that is not valid JSON, and counts it as not schema-valid first', async () => {
    const s = setup([rawOf('{"title": "cut off'), rawOf(jsonOf(validDescription()))]);
    const out = await describeVideo(makeVideo(1), s.deps, PROMOTE);
    expect(out).toMatchObject({
      status: 'repaired',
      firstSchemaValid: false,
      firstChecksPassed: null,
    });
    expect(out.record?.checkErrors[0]).toMatchObject({ code: 'schema' });
  });

  it('flags a zod failure (summary too short) as not schema-valid first', async () => {
    const s = setup([
      rawOf(jsonOf(validDescription({ summary: 'too short' }))),
      rawOf(jsonOf(validDescription())),
    ]);
    const out = await describeVideo(makeVideo(1), s.deps, PROMOTE);
    expect(out).toMatchObject({ status: 'repaired', firstSchemaValid: false });
    expect(out.record?.checkErrors).toEqual([
      expect.objectContaining({ code: 'schema', path: 'summary' }),
    ]);
  });
});

describe('describeVideo: needs_review', () => {
  it('keeps a schema-valid description that still fails the checks, with the final errors', async () => {
    const broken = s5Broken();
    const s = setup([rawOf(jsonOf(broken)), rawOf(jsonOf(broken))]);
    const video = makeVideo(1);
    const out = await describeVideo(video, s.deps, PROMOTE);
    expect(out).toMatchObject({ status: 'needs_review', calls: 2, cached: false });
    expect(out.record).toMatchObject({
      status: 'needs_review',
      valid: false,
      repairAttempted: true,
      rawOutput: null,
      isCurrent: true,
    });
    expect(out.record?.description).not.toBeNull();
    expect(out.record?.checkErrors[0]).toMatchObject({ code: 'S5' });
    // an invalid current description has no aspect rows
    expect(s.descriptions.aspectsOf(video.id)).toEqual([]);
  });

  it('stores the raw output when the final output is not even valid JSON', async () => {
    const s = setup([rawOf('nope'), rawOf('still nope')]);
    const out = await describeVideo(makeVideo(1), s.deps, PROMOTE);
    expect(out.status).toBe('needs_review');
    expect(out.record).toMatchObject({ description: null, rawOutput: 'still nope', valid: false });
  });

  it('is needs_review, not failed, when the budget guard refuses the repair', async () => {
    // The first reserve (about $0.16) fits $0.20; spend + the repair reserve does not.
    const s = setup([rawOf(jsonOf(s5Broken()))], { limits: { runUsd: 0.2, dailyUsd: 20 } });
    const out = await describeVideo(makeVideo(1), s.deps, PROMOTE);
    expect(out).toMatchObject({ status: 'needs_review', calls: 1 });
    expect(out.record).toMatchObject({ repairAttempted: false, valid: false });
    expect(out.record?.checkErrors[0]).toMatchObject({ code: 'S5' });
    expect(s.ledger.rows.map((r) => [r.call.purpose, r.call.status])).toEqual([
      ['describe', 'ok'],
      ['describe_repair', 'budget_refused'],
    ]);
  });
});

describe('describeVideo: failures write no row', () => {
  it('a first-call error is failed, with no row', async () => {
    const s = setup([httpError(400)]);
    const video = makeVideo(1);
    const out = await describeVideo(video, s.deps, PROMOTE);
    expect(out.status).toBe('failed');
    expect(out.error).toContain('HTTP 400');
    expect(await s.descriptions.listForVideo(TENANT, video.id)).toEqual([]);
  });

  it('a first-call budget refusal is failed, with no row and no call', async () => {
    const s = setup([rawOf(jsonOf(validDescription()))], {
      limits: { runUsd: 0.01, dailyUsd: 20 },
    });
    const out = await describeVideo(makeVideo(1), s.deps, PROMOTE);
    expect(out.status).toBe('failed');
    expect(out.error).toMatch(/Budget refused/);
    expect(s.client.calls).toHaveLength(0);
  });

  it('a repair call that errors is failed, so that a transient error is not cached as final', async () => {
    const s = setup([rawOf(jsonOf(s5Broken())), httpError(400)]);
    const video = makeVideo(1);
    const out = await describeVideo(video, s.deps, PROMOTE);
    expect(out).toMatchObject({ status: 'failed', calls: 1 });
    expect(out.error).toMatch(/repair call failed/);
    expect(await s.descriptions.findByCacheKey(TENANT, cacheKeyFor(s.deps, video))).toBeNull();
  });

  it('a video with no remote file is failed without a call', async () => {
    const s = setup([rawOf(jsonOf(validDescription()))]);
    const bare: VideoRecord = { ...makeVideo(2), remote: null };
    const out = await describeVideo(bare, s.deps, PROMOTE);
    expect(out.status).toBe('failed');
    expect(out.error).toMatch(/no remote file/);
    expect(s.client.calls).toHaveLength(0);
  });

  it('an aborted signal fails the video without a call', async () => {
    const s = setup([rawOf(jsonOf(validDescription()))]);
    const ac = new AbortController();
    ac.abort(new Error('stop'));
    const out = await describeVideo(makeVideo(1), { ...s.deps, signal: ac.signal }, PROMOTE);
    expect(out.status).toBe('failed');
    expect(s.client.calls).toHaveLength(0);
  });
});

describe('describeVideo: the cache', () => {
  it('a re-run makes 0 Gemini calls and writes a cache_hit ledger row', async () => {
    const s = setup([rawOf(jsonOf(validDescription()))]);
    const video = makeVideo(1);
    const first = await describeVideo(video, s.deps, PROMOTE);
    expect(s.client.calls).toHaveLength(1);

    const rerunId = randomUUID();
    const second = await describeVideo(video, { ...s.deps, runId: rerunId }, PROMOTE);
    expect(s.client.calls).toHaveLength(1); // no new call
    expect(second).toMatchObject({
      status: 'ok',
      cached: true,
      calls: 0,
      costUsd: 0,
      latencyMs: 0,
    });
    expect(second.record?.id).toBe(first.record?.id);

    const rows = s.ledger.rows.filter((r) => r.call.runId === rerunId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.call).toMatchObject({
      purpose: 'describe',
      cacheHit: true,
      attempts: 0,
      costUsd: 0,
      status: 'ok',
      requestHash: first.record?.cacheKey,
      promptVersion: 'describe.v1',
    });
  });

  it('the cache key ignores the Files URI, name and expiry', async () => {
    const s = setup([rawOf(jsonOf(validDescription()))]);
    const video = makeVideo(1);
    await describeVideo(video, s.deps, PROMOTE);

    const reuploaded: VideoRecord = {
      ...video,
      remote: {
        backend: 'gemini_files',
        name: 'files/brandnewupload',
        uri: 'https://generativelanguage.googleapis.com/v1beta/files/brandnewupload',
        expiresAt: new Date(Date.now() + 48 * 3600_000),
      },
    };
    expect(cacheKeyFor(s.deps, reuploaded)).toBe(cacheKeyFor(s.deps, video));
    const out = await describeVideo(reuploaded, s.deps, PROMOTE);
    expect(out.cached).toBe(true);
    expect(s.client.calls).toHaveLength(1);

    // ...and the YouTube fallback is the same video, too
    const yt: VideoRecord = {
      ...video,
      remote: { backend: 'youtube_url', name: null, uri: video.sourceUrl, expiresAt: null },
    };
    expect((await describeVideo(yt, s.deps, PROMOTE)).cached).toBe(true);
    expect(s.client.calls).toHaveLength(1);
  });

  it('the key changes with the content hash, model and prompt version', () => {
    const s = setup([]);
    const video = makeVideo(1);
    const key = cacheKeyFor(s.deps, video);
    expect(cacheKeyFor(s.deps, makeVideo(2))).not.toBe(key);
    expect(cacheKeyFor({ ...s.deps, model: 'gemini-3-flash-preview' }, video)).not.toBe(key);
    expect(cacheKeyFor({ ...s.deps, prompt: PROMPT_V2 }, video)).not.toBe(key);
    expect(cacheKeyFor({ ...s.deps, model: 'models/gemini-4-neon' }, video)).toBe(key);
  });

  it('a needs_review row is a cache hit too', async () => {
    const broken = s5Broken();
    const s = setup([rawOf(jsonOf(broken)), rawOf(jsonOf(broken))]);
    const video = makeVideo(1);
    await describeVideo(video, s.deps, PROMOTE);
    const callsBefore = s.client.calls.length;
    const again = await describeVideo(video, s.deps, PROMOTE);
    expect(again).toMatchObject({ status: 'needs_review', cached: true });
    expect(s.client.calls).toHaveLength(callsBefore);
  });
});

describe('describeVideo: reprocessing', () => {
  it('refuses a miss on a video with a current description unless forced', async () => {
    const s = setup([rawOf(jsonOf(validDescription()))]);
    const video = makeVideo(1);
    const v1 = await describeVideo(video, s.deps, PROMOTE);
    const callsBefore = s.client.calls.length;

    const v2deps = { ...s.deps, prompt: PROMPT_V2 };
    const refused = await describeVideo(video, v2deps, PROMOTE);
    expect(refused.status).toBe('failed');
    expect(refused.error).toMatch(/--force-reprocess/);
    expect(s.client.calls).toHaveLength(callsBefore);

    const forced = await describeVideo(video, v2deps, { promote: true, forceReprocess: true });
    expect(forced.status).toBe('ok');
    expect((await s.descriptions.findCurrent(TENANT, video.id))?.id).toBe(forced.record?.id);
    expect(forced.record?.id).not.toBe(v1.record?.id);
  });

  it('--no-promote writes a second row without touching the current one or the aspects', async () => {
    const s = setup([rawOf(jsonOf(validDescription()))]);
    const video = makeVideo(1);
    const current = await describeVideo(video, s.deps, PROMOTE);
    const side = await describeVideo(
      video,
      { ...s.deps, model: 'gemini-3-flash-preview' },
      { promote: false, forceReprocess: false },
    );
    expect(side.status).toBe('ok');
    expect(side.record).toMatchObject({ isCurrent: false, model: 'gemini-3-flash-preview' });
    expect((await s.descriptions.findCurrent(TENANT, video.id))?.id).toBe(current.record?.id);
    expect(
      s.descriptions.aspectsOf(video.id).every((a) => a.descriptionId === current.record?.id),
    ).toBe(true);
    expect(await s.descriptions.listForVideo(TENANT, video.id)).toHaveLength(2);
  });

  it('a forced promoting run promotes a cached --no-promote row with 0 calls', async () => {
    const s = setup([rawOf(jsonOf(validDescription())), rawOf(jsonOf(validDescription()))]);
    const video = makeVideo(1);
    const v1 = await describeVideo(video, s.deps, PROMOTE);
    const v2deps = { ...s.deps, prompt: PROMPT_V2 };
    const pilot = await describeVideo(video, v2deps, { promote: false, forceReprocess: false });
    expect(pilot.record?.isCurrent).toBe(false);
    const callsBefore = s.client.calls.length;

    const runId = randomUUID();
    const out = await describeVideo(
      video,
      { ...v2deps, runId },
      { promote: true, forceReprocess: true },
    );
    expect(out).toMatchObject({ status: 'ok', cached: true, calls: 0, costUsd: 0 });
    expect(out.record).toMatchObject({ id: pilot.record?.id, isCurrent: true });
    expect(s.client.calls).toHaveLength(callsBefore);
    expect((await s.descriptions.findCurrent(TENANT, video.id))?.id).toBe(pilot.record?.id);
    expect(
      s.descriptions.aspectsOf(video.id).every((a) => a.descriptionId === pilot.record?.id),
    ).toBe(true);
    const all = await s.descriptions.listForVideo(TENANT, video.id);
    expect(all.find((r) => r.id === v1.record?.id)?.isCurrent).toBe(false);
    const rows = s.ledger.rows.filter((r) => r.call.runId === runId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.call).toMatchObject({
      cacheHit: true,
      attempts: 0,
      promptVersion: 'describe.v2',
    });
  });

  it('refuses to promote a cached row over a current one unless forced, with no ledger row', async () => {
    const s = setup([rawOf(jsonOf(validDescription())), rawOf(jsonOf(validDescription()))]);
    const video = makeVideo(1);
    const v1 = await describeVideo(video, s.deps, PROMOTE);
    const v2deps = { ...s.deps, prompt: PROMPT_V2 };
    await describeVideo(video, v2deps, { promote: false, forceReprocess: false });

    const runId = randomUUID();
    const refused = await describeVideo(video, { ...v2deps, runId }, PROMOTE);
    expect(refused.status).toBe('failed');
    expect(refused.error).toMatch(/--force-reprocess to promote the cached describe\.v2 row/);
    expect((await s.descriptions.findCurrent(TENANT, video.id))?.id).toBe(v1.record?.id);
    expect(s.ledger.rows.filter((r) => r.call.runId === runId)).toHaveLength(0);
  });

  it('a cached row that is already current is returned as is', async () => {
    const s = setup([rawOf(jsonOf(validDescription()))]);
    const video = makeVideo(1);
    const first = await describeVideo(video, s.deps, PROMOTE);
    const again = await describeVideo(video, s.deps, PROMOTE);
    expect(again).toMatchObject({ cached: true, calls: 0 });
    expect(again.record).toEqual(first.record);
  });
});
