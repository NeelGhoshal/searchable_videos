import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { execa } from 'execa';
import { pipeHashed } from './hash.js';
import { canonicalExtOfPath } from './probe.js';

export interface DownloadedVideo {
  /** Final path: `<videosDir>/<sha256>.<ext>`. */
  path: string;
  sha256: string;
  bytes: number;
  ext: string;
  /** True when that file already existed (same bytes under another key or run). */
  reused: boolean;
}

export interface Downloader {
  download(url: string, signal?: AbortSignal): Promise<DownloadedVideo>;
}

export const DEFAULT_DOWNLOAD_TIMEOUT_MS = 300_000;

/**
 * Format selection (<= 720p):
 * - `-S res:720`: yt-dlp's `res` is min(width, height), so portrait 720x1280
 *   counts as 720p (a `[height<=720]` filter would wrongly reject it).
 * - A single muxed mp4 is preferred; YouTube rarely serves one now, so the
 *   normal path is video+audio merged by ffmpeg into mp4 (h264 + aac first).
 * The URL is a separate argument after `--`, because IDs may start with `-`.
 */
export function ytDlpArgs(url: string, outputTemplate: string): string[] {
  return [
    '-f',
    'b[ext=mp4]/bv*+ba/b',
    '-S',
    'res:720,vcodec:h264,acodec:aac',
    '--merge-output-format',
    'mp4',
    '-o',
    outputTemplate,
    '--no-progress',
    '--no-warnings',
    '--no-playlist',
    '--no-part',
    '--no-cache-dir',
    '--retries',
    '5',
    '--',
    url,
  ];
}

const SIDECAR_RE = /\.(?:part|ytdl|f\d+(?:-\d+)?\.[a-z0-9]+)$/i;

/** The finished media file in a yt-dlp work dir: the largest file that is not a part/format sidecar. */
export async function pickDownloadedFile(dir: string): Promise<string> {
  let best: { path: string; size: number } | undefined;
  for (const name of await readdir(dir)) {
    if (SIDECAR_RE.test(name)) continue;
    const path = join(dir, name);
    const info = await stat(path);
    if (info.isFile() && (!best || info.size > best.size)) best = { path, size: info.size };
  }
  if (!best) throw new Error('yt-dlp produced no output file');
  return best.path;
}

/**
 * Copies `src` to `<videosDir>/<sha>.<ext>` in one streaming pass, hashing in
 * the stream (stream/promises.pipeline), then renames the part file into place.
 * Does not delete `src`.
 */
export async function commitVideoFile(
  src: string,
  videosDir: string,
  ext: string,
  signal?: AbortSignal,
): Promise<DownloadedVideo> {
  await mkdir(videosDir, { recursive: true });
  const part = join(videosDir, `.${randomBytes(6).toString('hex')}.part`);
  try {
    const { sha256, bytes } = await pipeHashed(
      createReadStream(src),
      createWriteStream(part),
      signal,
    );
    const path = join(videosDir, `${sha256}.${ext}`);
    const existing = await stat(path).catch(() => null);
    if (existing?.size === bytes) {
      await rm(part, { force: true });
      return { path, sha256, bytes, ext, reused: true };
    }
    await rename(part, path);
    return { path, sha256, bytes, ext, reused: false };
  } catch (err) {
    await rm(part, { force: true });
    throw err;
  }
}

function lastLines(text: string, n: number): string {
  return text.trim().split(/\r?\n/).slice(-n).join(' | ');
}

export interface YtDlpDownloaderOptions {
  videosDir: string;
  /** Default `yt-dlp` from PATH. */
  binary?: string;
  timeoutMs?: number;
}

/** Real downloader: yt-dlp (<= 720p) into a work dir, then one hashed pass into the videos dir. */
export class YtDlpDownloader implements Downloader {
  constructor(private readonly opts: YtDlpDownloaderOptions) {}

  async download(url: string, signal?: AbortSignal): Promise<DownloadedVideo> {
    const work = join(this.opts.videosDir, `.work-${randomBytes(6).toString('hex')}`);
    await mkdir(work, { recursive: true });
    try {
      const cancel = AbortSignal.any([
        ...(signal ? [signal] : []),
        AbortSignal.timeout(this.opts.timeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS),
      ]);
      try {
        await execa(this.opts.binary ?? 'yt-dlp', ytDlpArgs(url, join(work, 'video.%(ext)s')), {
          stdin: 'ignore',
          cancelSignal: cancel,
        });
      } catch (err) {
        if (signal?.aborted) throw err;
        const stderr = (err as { stderr?: unknown }).stderr;
        const detail = typeof stderr === 'string' && stderr !== '' ? lastLines(stderr, 2) : null;
        throw new Error(`yt-dlp failed${detail ? `: ${detail}` : ''}`, { cause: err });
      }
      const file = await pickDownloadedFile(work);
      // One rule for the extension (P1 L4): the stored name must match what extForMime derives.
      const ext = canonicalExtOfPath(file);
      return await commitVideoFile(file, this.opts.videosDir, ext, signal);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }
}
