import { createHash } from 'node:crypto';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Downloader, DownloadedVideo } from '../../../src/ingest/download.js';
import type { ProbeResult, Prober } from '../../../src/ingest/probe.js';
import type { Uploader, UploadRequest } from '../../../src/ingest/upload.js';
import type { ManifestIngestRow, RemoteFile } from '../../../src/schemas/video.js';
import { MANIFEST_COLUMNS } from '../../../src/schemas/video.js';

export const TENANT = '3f2b8c1e-6d4a-4b7e-9a51-0c2d7e8f9a10';

export const keyOf = (n: number): string => `vid${String(n).padStart(8, '0')}`;

export function rowOf(n: number): ManifestIngestRow {
  const videoKey = keyOf(n);
  return { videoKey, url: `https://www.youtube.com/watch?v=${videoKey}`, durationSec: 60 };
}

export async function makeTempDir(): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'sv-ingest-'));
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

const keyFromUrl = (url: string): string => url.slice(-11);

/** Writes a small deterministic file per video, like yt-dlp + commitVideoFile would. */
export class FakeDownloader implements Downloader {
  calls: string[] = [];
  failFor = new Set<string>();
  constructor(private readonly dir: string) {}

  async download(url: string): Promise<DownloadedVideo> {
    this.calls.push(url);
    const key = keyFromUrl(url);
    if (this.failFor.has(key)) throw new Error(`yt-dlp failed for ${key}`);
    const body = Buffer.from(`fake video bytes for ${key}`);
    const sha256 = createHash('sha256').update(body).digest('hex');
    const path = join(this.dir, `${sha256}.mp4`);
    const reused = await stat(path).then(
      () => true,
      () => false,
    );
    await writeFile(path, body);
    return { path, sha256, bytes: body.length, ext: 'mp4', reused };
  }
}

export class FakeProber implements Prober {
  calls = 0;
  durations = new Map<string, number>();
  probe(path: string): Promise<ProbeResult> {
    this.calls += 1;
    const ms = [...this.durations.entries()].find(([k]) => path.includes(k))?.[1] ?? 60_000;
    return Promise.resolve({ durationMs: ms, width: 720, height: 1280, mimeType: 'video/mp4' });
  }
}

export class FakeUploader implements Uploader {
  calls: UploadRequest[] = [];
  failFor = new Set<string>();
  constructor(private readonly now: () => number = Date.now) {}

  upload(req: UploadRequest): Promise<RemoteFile> {
    this.calls.push(req);
    if (this.failFor.has(req.displayName)) return Promise.reject(new Error('upload exploded'));
    return Promise.resolve({
      backend: 'gemini_files',
      name: `files/${req.displayName.toLowerCase()}`,
      uri: `https://generativelanguage.googleapis.com/v1beta/files/${req.displayName.toLowerCase()}`,
      expiresAt: new Date(this.now() + 48 * 3600_000),
    });
  }
}

/** A valid manifest record, as CSV cells. */
export function manifestRecord(
  over: Partial<Record<(typeof MANIFEST_COLUMNS)[number], string>> = {},
): Record<string, string> {
  return {
    videoKey: 'abcdefghij1',
    url: 'https://www.youtube.com/watch?v=abcdefghij1',
    brand: 'Acme',
    product: 'Buds 2',
    category: 'earbuds',
    language: 'en',
    durationSec: '90',
    kind: 'review',
    priceComplaint: 'no',
    notes: '',
    ...over,
  };
}
