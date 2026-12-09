import { rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import pLimit from 'p-limit';
import {
  MANIFEST_RULES,
  canonicalYoutubeUrl,
  type ManifestIngestRow,
  type RemoteFile,
  type VideoRecord,
  type VideoStore,
} from '../schemas/video.js';
import type { Downloader } from './download.js';
import { extForMime, type Prober } from './probe.js';
import type { Uploader } from './upload.js';

/** A Files API upload is reused only while it has more than this left (they live 48h). */
export const UPLOAD_REUSE_MARGIN_MS = 6 * 60 * 60 * 1000;
/** Warn when ffprobe and the manifest disagree on the duration by more than this. */
export const DURATION_WARN_TOLERANCE_SEC = 2;
export const DEFAULT_INGEST_CONCURRENCY = 3;

/** True when the row's Files API upload is still usable. A `youtube_url` row never is. */
export function hasFreshUpload(remote: RemoteFile | null, nowMs: number): boolean {
  return (
    remote?.backend === 'gemini_files' &&
    remote.expiresAt !== null &&
    remote.expiresAt.getTime() > nowMs + UPLOAD_REUSE_MARGIN_MS
  );
}

/** Local file for a stored row. Derived, never stored (contract C2). */
export function localVideoPath(
  videosDir: string,
  v: Pick<VideoRecord, 'contentSha256' | 'mimeType'>,
): string {
  return join(videosDir, `${v.contentSha256}.${extForMime(v.mimeType)}`);
}

export interface IngestDeps {
  store: VideoStore;
  downloader: Downloader;
  prober: Prober;
  uploader: Uploader;
  tenantId: string;
  videosDir: string;
  concurrency?: number;
  /** Clock seam (Date.now by default). */
  now?: () => number;
  warn?: (message: string) => void;
  signal?: AbortSignal;
}

export interface VideoOutcome {
  videoKey: string;
  status: 'ok' | 'failed';
  downloaded: boolean;
  uploaded: boolean;
  /** Ended on the `youtube_url` fallback. */
  fallback: boolean;
  /** Nothing to do: no download and no upload. */
  skipped: boolean;
  error?: string;
}

export interface IngestSummary {
  ok: number;
  failed: number;
  downloads: number;
  uploads: number;
  fallbacks: number;
  skipped: number;
  seconds: number;
  outcomes: VideoOutcome[];
}

export function formatSummary(s: IngestSummary): string {
  return `ingest: ${s.ok} ok, ${s.failed} failed, downloads=${s.downloads}, uploads=${s.uploads}, fallbacks=${s.fallbacks}, skipped=${s.skipped}, ${s.seconds.toFixed(1)}s`;
}

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

async function fileHasBytes(path: string, bytes: number): Promise<boolean> {
  const info = await stat(path).catch(() => null);
  return info?.isFile() === true && info.size === bytes;
}

/** Ingests one video. Never throws for a per-video problem: it returns a failed outcome. */
export async function ingestVideo(row: ManifestIngestRow, deps: IngestDeps): Promise<VideoOutcome> {
  const now = deps.now ?? Date.now;
  const warn = deps.warn ?? (() => undefined);
  const { signal } = deps;
  const outcome: VideoOutcome = {
    videoKey: row.videoKey,
    status: 'failed',
    downloaded: false,
    uploaded: false,
    fallback: false,
    skipped: false,
  };
  try {
    signal?.throwIfAborted();
    const sourceUrl = canonicalYoutubeUrl(row.videoKey);
    let record = await deps.store.findByExternalKey(deps.tenantId, row.videoKey);

    // Download + probe, unless the row exists and the local file matches it.
    const haveFile = record
      ? await fileHasBytes(localVideoPath(deps.videosDir, record), record.bytes)
      : false;
    if (!record || !haveFile) {
      const dl = await deps.downloader.download(row.url, signal);
      const cleanup = async (): Promise<void> => {
        if (!dl.reused) await rm(dl.path, { force: true });
      };
      try {
        const probe = await deps.prober.probe(dl.path, signal);
        const probedSec = Math.round(probe.durationMs / 1000);
        if (
          probedSec < MANIFEST_RULES.minDurationSec ||
          probedSec > MANIFEST_RULES.maxDurationSec
        ) {
          throw new Error(
            `duration ${(probe.durationMs / 1000).toFixed(1)}s is outside ${MANIFEST_RULES.minDurationSec}-${MANIFEST_RULES.maxDurationSec}s`,
          );
        }
        if (Math.abs(probe.durationMs / 1000 - row.durationSec) > DURATION_WARN_TOLERANCE_SEC) {
          warn(
            `${row.videoKey}: probed duration ${(probe.durationMs / 1000).toFixed(1)}s differs from manifest ${row.durationSec}s`,
          );
        }
        record = await deps.store.upsert({
          tenantId: deps.tenantId,
          externalKey: row.videoKey,
          sourceUrl,
          contentSha256: dl.sha256,
          bytes: dl.bytes,
          durationMs: probe.durationMs,
          width: probe.width,
          height: probe.height,
          mimeType: probe.mimeType,
        });
      } catch (err) {
        await cleanup();
        throw err;
      }
      outcome.downloaded = true;
    }

    // Upload, unless a fresh Files API upload exists. On failure, use the YouTube URL.
    if (hasFreshUpload(record.remote, now())) {
      outcome.skipped = !outcome.downloaded;
    } else {
      let remote: RemoteFile;
      try {
        signal?.throwIfAborted();
        remote = await deps.uploader.upload(
          {
            path: localVideoPath(deps.videosDir, record),
            mimeType: record.mimeType,
            displayName: row.videoKey,
          },
          signal,
        );
        outcome.uploaded = true;
      } catch (err) {
        if (signal?.aborted) throw err;
        warn(`${row.videoKey}: upload failed, using the YouTube URL: ${errorMessage(err)}`);
        remote = { backend: 'youtube_url', name: null, uri: sourceUrl, expiresAt: null };
        outcome.fallback = true;
      }
      await deps.store.setRemote(deps.tenantId, record.id, remote);
    }
    outcome.status = 'ok';
  } catch (err) {
    outcome.status = 'failed';
    outcome.error = errorMessage(err);
  }
  return outcome;
}

/** Ingests every row with bounded concurrency. One failed video never stops the others. */
export async function ingestAll(
  rows: readonly ManifestIngestRow[],
  deps: IngestDeps,
): Promise<IngestSummary> {
  const now = deps.now ?? Date.now;
  const started = now();
  const limit = pLimit(deps.concurrency ?? DEFAULT_INGEST_CONCURRENCY);
  const outcomes = await Promise.all(rows.map((row) => limit(() => ingestVideo(row, deps))));
  const ok = outcomes.filter((o) => o.status === 'ok');
  return {
    ok: ok.length,
    failed: outcomes.length - ok.length,
    downloads: outcomes.filter((o) => o.downloaded).length,
    uploads: outcomes.filter((o) => o.uploaded).length,
    fallbacks: outcomes.filter((o) => o.status === 'ok' && o.fallback).length,
    skipped: ok.filter((o) => o.skipped).length,
    seconds: (now() - started) / 1000,
    outcomes,
  };
}
