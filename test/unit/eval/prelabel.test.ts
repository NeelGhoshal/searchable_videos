import { access, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  GOLD_INDEX_FILE,
  PRELABEL_MAX_OUTPUT_TOKENS,
  estimatePrelabel,
  formatPrelabelSummary,
  parseGoldIndex,
  parseGoldPrompt,
  parsePrelabelOutput,
  prelabelAll,
  prelabelVideo,
  recordPrelabelIndex,
  serializeDescription,
  serializeGoldIndex,
  type PrelabelDeps,
} from '../../../src/eval/gold.js';
import { InMemoryVideoStore } from '../../../src/ingest/memoryStore.js';
import { InMemoryLedger } from '../../../src/llm/ledger.js';
import type { LlmPart, RawGenerateResult } from '../../../src/llm/types.js';
import { servingSchema } from '../../../src/llm/servingSchema.js';
import { videoDescriptionJsonSchema } from '../../../src/schemas/videoDescription.js';
import { OK_RESULT, fakeClient, httpError, makeCtx } from '../llm/helpers.js';
import { TENANT, VIDEO_KEY, ingestedVideo, makeDescription, makeGoldDir } from './helpers.js';

const MODEL = 'gemini-4-carbon';
const PROMPT = parseGoldPrompt('---\nversion: gold.v1\n---\nLabel the video.\n');
const DURATION_SEC = 120; // ceil(119_400 / 1000)

const okText = (d = makeDescription({}, DURATION_SEC)) => ({
  ...OK_RESULT,
  text: JSON.stringify(d),
});

describe('parsePrelabelOutput', () => {
  it('overwrites the model durationSec with the probed value', () => {
    const r = parsePrelabelOutput(JSON.stringify(makeDescription({}, 99)), 120);
    expect(r).toMatchObject({ ok: true, checkErrors: [] });
    expect(r.ok && r.description.durationSec).toBe(120);
  });

  it('fails on non-JSON, a non-object and a schema error', () => {
    for (const text of ['{nope', '[]', '"x"', JSON.stringify({ title: 'x' })]) {
      const r = parsePrelabelOutput(text, 120);
      expect(r.ok).toBe(false);
      expect(!r.ok && r.errors[0]?.code).toBe('schema');
    }
  });

  it('returns the description with S-check errors when only a semantic check fails', () => {
    const bad = makeDescription({
      complaints: [{ text: 'Tinny.', aspect: 'sound', severity: 2, startSec: 5 }],
    });
    const r = parsePrelabelOutput(JSON.stringify(bad), 120);
    expect(r.ok).toBe(true);
    expect(r.ok && r.checkErrors.map((e) => e.code)).toEqual(['S5']);
  });
});

describe('prelabel', () => {
  let goldDir: string;
  let cleanup: () => Promise<void>;
  beforeEach(async () => {
    ({ dir: goldDir, cleanup } = await makeGoldDir());
  });
  afterEach(async () => {
    await cleanup();
  });

  async function setup(script: Array<RawGenerateResult | Error> = [okText()]) {
    const client = fakeClient(script);
    const { ctx, ledger } = makeCtx({ client });
    const store = new InMemoryVideoStore();
    const video = await ingestedVideo(store);
    const deps: PrelabelDeps = {
      ctx,
      store,
      tenantId: TENANT,
      model: MODEL,
      prompt: PROMPT,
      goldDir,
      runId: null,
    };
    if (!(ledger instanceof InMemoryLedger)) throw new Error('expected InMemoryLedger');
    return { client, ledger, store, video, deps };
  }

  const fileExists = (name: string) =>
    access(join(goldDir, name)).then(
      () => true,
      () => false,
    );

  it('writes the prelabel through generate with the contract request and ledger row', async () => {
    const { client, ledger, video, deps } = await setup();
    const outcome = await prelabelVideo(deps, VIDEO_KEY);

    expect(outcome).toMatchObject({ videoKey: VIDEO_KEY, status: 'written', checkErrors: [] });
    expect(outcome.costUsd).toBeGreaterThan(0);
    const written = await readFile(join(goldDir, `${VIDEO_KEY}.prelabel.json`), 'utf8');
    expect(written).toBe(serializeDescription(makeDescription({}, DURATION_SEC)));

    expect(client.calls).toHaveLength(1);
    const req = client.calls[0];
    expect(req).toMatchObject({
      model: MODEL,
      systemInstruction: 'Label the video.',
      responseMimeType: 'application/json',
      thinkingLevel: 'medium',
      maxOutputTokens: PRELABEL_MAX_OUTPUT_TOKENS,
    });
    // The served schema, not the contract schema: Gemini rejects the strict one.
    expect(req?.responseJsonSchema).toEqual(servingSchema(videoDescriptionJsonSchema()));
    expect(req?.responseJsonSchema).not.toEqual(videoDescriptionJsonSchema());
    // Order: video, then the variable text.
    const [part, textPart] = req?.contents as LlmPart[];
    expect(part).toEqual({ fileData: { fileUri: video.remote?.uri, mimeType: 'video/mp4' } });
    expect(textPart).toHaveProperty('text');
    expect((textPart as { text: string }).text).toContain('120 seconds');

    expect(ledger.rows).toHaveLength(1);
    expect(ledger.rows[0]?.call).toMatchObject({
      purpose: 'prelabel',
      model: MODEL,
      promptVersion: 'gold.v1',
      schemaVersion: '1',
      tenantId: null,
      subjectRef: video.contentSha256,
      status: 'ok',
    });
  });

  it('passes a youtube_url remote without a mime type', async () => {
    const { client, store, video, deps } = await setup();
    await store.setRemote(TENANT, video.id, {
      backend: 'youtube_url',
      name: null,
      uri: video.sourceUrl,
      expiresAt: null,
    });
    await prelabelVideo(deps, VIDEO_KEY);
    const [part] = client.calls[0]?.contents as LlmPart[];
    expect(part).toEqual({ fileData: { fileUri: video.sourceUrl } });
  });

  it('skips with no call when the prelabel file exists', async () => {
    const { client, ledger, deps } = await setup();
    await writeFile(join(goldDir, `${VIDEO_KEY}.prelabel.json`), '{}');
    expect(await prelabelVideo(deps, VIDEO_KEY)).toMatchObject({ status: 'skipped', costUsd: 0 });
    expect(client.calls).toHaveLength(0);
    expect(ledger.rows).toHaveLength(0);
    expect(await readFile(join(goldDir, `${VIDEO_KEY}.prelabel.json`), 'utf8')).toBe('{}');
  });

  it('keeps the draft when only a semantic check fails', async () => {
    const bad = makeDescription(
      { complaints: [{ text: 'Tinny.', aspect: 'sound', severity: 2, startSec: 5 }] },
      DURATION_SEC,
    );
    const { deps } = await setup([okText(bad)]);
    const outcome = await prelabelVideo(deps, VIDEO_KEY);
    expect(outcome.status).toBe('written');
    expect(outcome.checkErrors.map((e) => e.code)).toEqual(['S5']);
    expect(await fileExists(`${VIDEO_KEY}.prelabel.json`)).toBe(true);
  });

  it('saves the raw text, not a prelabel, when the output is not schema-valid', async () => {
    const { client, deps } = await setup([{ ...OK_RESULT, text: '{"title":"x"}' }]);
    const outcome = await prelabelVideo(deps, VIDEO_KEY);
    expect(outcome.status).toBe('invalid');
    expect(outcome.costUsd).toBeGreaterThan(0);
    expect(await fileExists(`${VIDEO_KEY}.prelabel.json`)).toBe(false);
    expect(await readFile(join(goldDir, `${VIDEO_KEY}.prelabel.raw.txt`), 'utf8')).toBe(
      '{"title":"x"}',
    );
    expect(client.calls).toHaveLength(1);
  });

  it('fails with no call when the video is not ingested, has no remote or is about to expire', async () => {
    const { client, store, deps } = await setup();
    const missing = await prelabelVideo(deps, 'AAAAAAAAAAA');
    expect(missing.status).toBe('failed');
    expect(missing.error).toContain('pnpm ingest');
    await ingestedVideo(store, { key: 'BBBBBBBBBBB', remote: false });
    const noRemote = await prelabelVideo(deps, 'BBBBBBBBBBB');
    expect(noRemote.status).toBe('failed');
    expect(noRemote.error).toContain('no remote file');
    await ingestedVideo(store, { key: 'CCCCCCCCCCC', expiresInMs: 30 * 60_000 });
    const expiring = await prelabelVideo(deps, 'CCCCCCCCCCC');
    expect(expiring.status).toBe('failed');
    expect(expiring.error).toContain('expires');
    expect(client.calls).toHaveLength(0);
  });

  it('reports a failed call without throwing, and records no prelabel', async () => {
    const { ledger, deps } = await setup([httpError(400)]);
    const outcome = await prelabelVideo(deps, VIDEO_KEY);
    expect(outcome).toMatchObject({ status: 'failed', costUsd: 0 });
    expect(await fileExists(`${VIDEO_KEY}.prelabel.json`)).toBe(false);
    expect(ledger.rows[0]?.call.status).toBe('error');
  });

  it('prelabelAll continues after a failure and keeps the key order', async () => {
    const { store, deps } = await setup();
    await ingestedVideo(store, { key: 'DDDDDDDDDDD', remote: false });
    await ingestedVideo(store, { key: 'EEEEEEEEEEE' });
    const outcomes = await prelabelAll(deps, [VIDEO_KEY, 'DDDDDDDDDDD', 'EEEEEEEEEEE']);
    expect(outcomes.map((o) => [o.videoKey, o.status])).toEqual([
      [VIDEO_KEY, 'written'],
      ['DDDDDDDDDDD', 'failed'],
      ['EEEEEEEEEEE', 'written'],
    ]);
    expect(formatPrelabelSummary(outcomes)).toMatch(
      /^prelabel: 2 written, 0 skipped, 0 invalid, 1 failed, \$0\.\d{4}$/,
    );
  });

  it('estimatePrelabel counts tokens, prices at the gold model, and skips existing prelabels', async () => {
    const { client, store, deps } = await setup();
    await ingestedVideo(store, { key: 'FFFFFFFFFFF' });
    await writeFile(join(goldDir, 'FFFFFFFFFFF.prelabel.json'), '{}');
    const estimates = await estimatePrelabel(deps, [VIDEO_KEY, 'FFFFFFFFFFF']);
    expect(estimates).toHaveLength(1);
    const [e] = estimates;
    // fakeClient.countTokens returns 42. Carbon: $4 in / $20 out per 1M.
    expect(e?.inputTokens).toBe(42);
    expect(e?.expectedUsd).toBeCloseTo((42 * 4 + 4096 * 20) / 1e6, 9);
    expect(e?.upperUsd).toBeCloseTo((42 * 4 + 8192 * 20) / 1e6, 9);
    expect(client.calls).toHaveLength(0);
  });

  it('recordPrelabelIndex adds unverified entries and never touches existing ones', async () => {
    const verified = {
      videoKey: VIDEO_KEY,
      prelabelModel: 'gemini-4-carbon',
      prelabelPromptVersion: 'gold.v1',
      humanVerified: true,
      verifiedAt: '2026-12-10T09:00:00Z',
    };
    await writeFile(join(goldDir, GOLD_INDEX_FILE), serializeGoldIndex([verified]));
    const outcome = (videoKey: string, status: 'written' | 'skipped' | 'failed') => ({
      videoKey,
      status,
      costUsd: 0,
      modelVersion: null,
      checkErrors: [],
    });
    await recordPrelabelIndex(
      goldDir,
      [
        outcome(VIDEO_KEY, 'written'),
        outcome('GG2MLcR9OnE', 'written'),
        outcome('K0DIOfuEsXA', 'skipped'),
        outcome('Sdu72xtLHaw', 'failed'),
      ],
      MODEL,
      'gold.v1',
    );
    const entries = parseGoldIndex(await readFile(join(goldDir, GOLD_INDEX_FILE), 'utf8'));
    expect(entries).toEqual([
      verified,
      {
        videoKey: 'GG2MLcR9OnE',
        prelabelModel: MODEL,
        prelabelPromptVersion: 'gold.v1',
        humanVerified: false,
        verifiedAt: null,
      },
    ]);
  });
});
