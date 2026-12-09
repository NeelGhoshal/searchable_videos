import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryVideoStore } from '../../../src/ingest/memoryStore.js';
import {
  UPLOAD_REUSE_MARGIN_MS,
  formatSummary,
  hasFreshUpload,
  ingestAll,
  localVideoPath,
  type IngestDeps,
} from '../../../src/ingest/orchestrator.js';
import type { Downloader } from '../../../src/ingest/download.js';
import type { RemoteFile } from '../../../src/schemas/video.js';
import {
  FakeDownloader,
  FakeProber,
  FakeUploader,
  TENANT,
  keyOf,
  makeTempDir,
  rowOf,
} from './helpers.js';

const HOUR = 3_600_000;
let tmp: Awaited<ReturnType<typeof makeTempDir>>;

beforeEach(async () => {
  tmp = await makeTempDir();
});
afterEach(async () => {
  vi.useRealTimers();
  await tmp.cleanup();
});

function setup(over: Partial<IngestDeps> = {}) {
  const store = new InMemoryVideoStore();
  const downloader = new FakeDownloader(tmp.dir);
  const prober = new FakeProber();
  const uploader = new FakeUploader();
  const warnings: string[] = [];
  const deps: IngestDeps = {
    store,
    downloader,
    prober,
    uploader,
    tenantId: TENANT,
    videosDir: tmp.dir,
    warn: (m) => warnings.push(m),
    ...over,
  };
  return { store, downloader, prober, uploader, deps, warnings };
}

const rows = (n: number) => Array.from({ length: n }, (_, i) => rowOf(i + 1));

describe('ingestAll', () => {
  it('first run downloads and uploads everything; a re-run does 0 downloads and 0 uploads', async () => {
    const { deps, downloader, uploader, store } = setup();
    const first = await ingestAll(rows(5), deps);
    expect(first).toMatchObject({
      ok: 5,
      failed: 0,
      downloads: 5,
      uploads: 5,
      fallbacks: 0,
      skipped: 0,
    });
    expect(downloader.calls).toHaveLength(5);
    expect(uploader.calls).toHaveLength(5);
    const stored = await store.list(TENANT);
    expect(stored).toHaveLength(5);
    expect(stored.every((v) => v.remote?.backend === 'gemini_files')).toBe(true);

    const second = await ingestAll(rows(5), deps);
    expect(second).toMatchObject({
      ok: 5,
      failed: 0,
      downloads: 0,
      uploads: 0,
      fallbacks: 0,
      skipped: 5,
    });
    expect(downloader.calls).toHaveLength(5);
    expect(uploader.calls).toHaveLength(5);
    expect(formatSummary(second)).toMatch(
      /^ingest: 5 ok, 0 failed, downloads=0, uploads=0, fallbacks=0, skipped=5, \d+\.\ds$/,
    );
  });

  it('stores the canonical watch URL even when the manifest used /shorts/', async () => {
    const { deps, store } = setup();
    const key = keyOf(1);
    await ingestAll(
      [{ videoKey: key, url: `https://www.youtube.com/shorts/${key}`, durationSec: 60 }],
      deps,
    );
    const v = await store.findByExternalKey(TENANT, key);
    expect(v?.sourceUrl).toBe(`https://www.youtube.com/watch?v=${key}`);
    expect(v).toMatchObject({
      durationMs: 60_000,
      width: 720,
      height: 1280,
      mimeType: 'video/mp4',
    });
  });

  it('isolates failures: one failing video does not stop the others', async () => {
    const { deps, downloader, uploader, store } = setup();
    downloader.failFor.add(keyOf(2));
    uploader.failFor.add(keyOf(4)); // a failed upload is a fallback, not a failure
    const s = await ingestAll(rows(5), deps);
    expect(s).toMatchObject({ ok: 4, failed: 1, downloads: 4, uploads: 3, fallbacks: 1 });
    const failed = s.outcomes.filter((o) => o.status === 'failed');
    expect(failed.map((o) => o.videoKey)).toEqual([keyOf(2)]);
    expect(failed[0]?.error).toMatch(/yt-dlp failed/);
    expect(await store.findByExternalKey(TENANT, keyOf(2))).toBeNull(); // no row without a download
    expect((await store.list(TENANT)).map((v) => v.externalKey)).toEqual([
      keyOf(1),
      keyOf(3),
      keyOf(4),
      keyOf(5),
    ]);
  });

  it('retries only the failed video on the next run', async () => {
    const { deps, downloader } = setup();
    downloader.failFor.add(keyOf(2));
    await ingestAll(rows(3), deps);
    downloader.failFor.clear();
    downloader.calls = [];
    const s = await ingestAll(rows(3), deps);
    expect(downloader.calls).toHaveLength(1);
    expect(s).toMatchObject({ ok: 3, failed: 0, downloads: 1, uploads: 1, skipped: 2 });
  });

  it('falls back to the YouTube URL when the upload fails, and retries the upload next run', async () => {
    const { deps, uploader, store } = setup();
    uploader.failFor.add(keyOf(1));
    const first = await ingestAll(rows(2), deps);
    expect(first).toMatchObject({ ok: 2, failed: 0, downloads: 2, uploads: 1, fallbacks: 1 });
    const v = await store.findByExternalKey(TENANT, keyOf(1));
    expect(v?.remote).toEqual({
      backend: 'youtube_url',
      name: null,
      uri: `https://www.youtube.com/watch?v=${keyOf(1)}`,
      expiresAt: null,
    });
    expect(first.outcomes.find((o) => o.videoKey === keyOf(1))).toMatchObject({
      fallback: true,
      uploaded: false,
    });
    expect(formatSummary(first)).toContain('fallbacks=1');

    // youtube_url is a degraded state, not a cache hit: the next run retries.
    uploader.failFor.clear();
    const second = await ingestAll(rows(2), deps);
    expect(second).toMatchObject({ downloads: 0, uploads: 1, fallbacks: 0, skipped: 1 });
    expect((await store.findByExternalKey(TENANT, keyOf(1)))?.remote?.backend).toBe('gemini_files');
  });

  it('keeps the fallback if the retried upload fails again', async () => {
    const { deps, uploader } = setup();
    uploader.failFor.add(keyOf(1));
    await ingestAll(rows(1), deps);
    const again = await ingestAll(rows(1), deps);
    expect(again).toMatchObject({ ok: 1, uploads: 0, fallbacks: 1, skipped: 0 });
  });

  it('re-downloads when the local file is missing or the wrong size', async () => {
    const { deps, downloader, store } = setup();
    await ingestAll(rows(2), deps);
    const v = await store.findByExternalKey(TENANT, keyOf(1));
    if (!v) throw new Error('row missing');
    await rm(localVideoPath(tmp.dir, v));
    const s = await ingestAll(rows(2), deps);
    expect(s).toMatchObject({ downloads: 1, uploads: 0, skipped: 1 });
    expect(downloader.calls).toHaveLength(3);
  });

  it('fails a video whose probed duration is outside 30-240s and removes its file', async () => {
    const { deps, prober, store } = setup();
    prober.durations.set('', 12_000); // every path matches ''
    const s = await ingestAll(rows(1), deps);
    expect(s).toMatchObject({ ok: 0, failed: 1, downloads: 0 });
    expect(s.outcomes[0]?.error).toMatch(/outside 30-240s/);
    expect(await store.list(TENANT)).toEqual([]);
    expect(await readdir(tmp.dir)).toEqual([]);
  });

  it('accepts a duration that rounds into range and warns on a >2s mismatch with the manifest', async () => {
    const { deps, prober, warnings } = setup();
    prober.durations.set('', 29_700); // rounds to 30
    const s = await ingestAll(rows(1), deps);
    expect(s.ok).toBe(1);
    expect(warnings.join()).toMatch(/differs from manifest 60s/);
  });

  it('reports a sha collision with another video as a failure and keeps the other file', async () => {
    const { deps, store } = setup();
    // Both keys "download" the same bytes.
    const same: Downloader = {
      download: () =>
        new FakeDownloader(tmp.dir).download(`https://www.youtube.com/watch?v=${keyOf(1)}`),
    };
    const s = await ingestAll(rows(2), { ...deps, downloader: same, concurrency: 1 });
    expect(s).toMatchObject({ ok: 1, failed: 1 });
    expect(s.outcomes[1]?.error).toMatch(/already belongs/);
    expect((await store.list(TENANT)).map((v) => v.externalKey)).toEqual([keyOf(1)]);
    expect(await readdir(tmp.dir)).toHaveLength(1);
  });

  it('runs at most 3 videos at a time by default', async () => {
    const inner = new FakeDownloader(tmp.dir);
    let active = 0;
    let peak = 0;
    const slow: Downloader = {
      download: async (url) => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 5));
        const dl = await inner.download(url);
        active -= 1;
        return dl;
      },
    };
    const { deps } = setup({ downloader: slow });
    const s = await ingestAll(rows(9), deps);
    expect(s.ok).toBe(9);
    expect(peak).toBe(3);
  });

  it('stops promptly when aborted: nothing is downloaded and every video is reported failed', async () => {
    const ac = new AbortController();
    ac.abort(new Error('interrupted'));
    const { deps, downloader } = setup({ signal: ac.signal });
    const s = await ingestAll(rows(3), deps);
    expect(s).toMatchObject({ ok: 0, failed: 3, downloads: 0 });
    expect(downloader.calls).toEqual([]);
  });

  it('does not fall back when the upload was aborted', async () => {
    const ac = new AbortController();
    const { deps, store } = setup({ signal: ac.signal });
    deps.uploader = {
      upload: () => {
        ac.abort(new Error('interrupted'));
        return Promise.reject(new Error('aborted'));
      },
    };
    const s = await ingestAll(rows(1), deps);
    expect(s).toMatchObject({ failed: 1, fallbacks: 0 });
    expect((await store.list(TENANT))[0]?.remote).toBeNull();
  });
});

describe('Files API expiry margin (fake timers)', () => {
  const T0 = new Date('2026-12-09T10:00:00Z');

  it('reuses an upload with more than 6h left and re-uploads once it is within 6h', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    const { deps, uploader, downloader } = setup();
    deps.uploader = uploader; // FakeUploader stamps expiresAt = Date.now() + 48h

    expect(await ingestAll(rows(1), deps)).toMatchObject({ uploads: 1 });

    vi.setSystemTime(new Date(T0.getTime() + 41 * HOUR)); // 7h left
    expect(await ingestAll(rows(1), deps)).toMatchObject({ uploads: 0, skipped: 1 });

    vi.setSystemTime(new Date(T0.getTime() + 42 * HOUR - 1)); // just over 6h left
    expect(await ingestAll(rows(1), deps)).toMatchObject({ uploads: 0, skipped: 1 });

    vi.setSystemTime(new Date(T0.getTime() + 42 * HOUR)); // exactly 6h left: not strictly greater
    expect(await ingestAll(rows(1), deps)).toMatchObject({ uploads: 1, downloads: 0, skipped: 0 });

    expect(uploader.calls).toHaveLength(2);
    expect(downloader.calls).toHaveLength(1);
  });

  it('hasFreshUpload applies the strict 6h margin and rejects non-Files backends', () => {
    const now = T0.getTime();
    const files = (ms: number): RemoteFile => ({
      backend: 'gemini_files',
      name: 'files/a',
      uri: 'https://generativelanguage.googleapis.com/v1beta/files/a',
      expiresAt: new Date(now + ms),
    });
    expect(UPLOAD_REUSE_MARGIN_MS).toBe(6 * HOUR);
    expect(hasFreshUpload(files(6 * HOUR + 1), now)).toBe(true);
    expect(hasFreshUpload(files(6 * HOUR), now)).toBe(false);
    expect(hasFreshUpload(files(-1), now)).toBe(false);
    expect(hasFreshUpload(null, now)).toBe(false);
    expect(
      hasFreshUpload(
        {
          backend: 'youtube_url',
          name: null,
          uri: 'https://www.youtube.com/watch?v=abcdefghij1',
          expiresAt: null,
        },
        now,
      ),
    ).toBe(false);
  });
});

describe('localVideoPath', () => {
  it('derives <sha>.<ext> from the row', () => {
    expect(localVideoPath('d', { contentSha256: 'a'.repeat(64), mimeType: 'video/mp4' })).toBe(
      join('d', `${'a'.repeat(64)}.mp4`),
    );
  });
});
