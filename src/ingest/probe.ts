import { extname } from 'node:path';
import { execa } from 'execa';

export interface ProbeResult {
  durationMs: number;
  width: number | null;
  height: number | null;
  mimeType: string;
}

export interface Prober {
  probe(path: string, signal?: AbortSignal): Promise<ProbeResult>;
}

const MIME_BY_EXT: Record<string, string> = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
};

export function mimeForExt(ext: string): string {
  const mime = MIME_BY_EXT[ext.toLowerCase()];
  if (!mime) throw new Error(`Unsupported video extension .${ext}`);
  return mime;
}

/**
 * The one place that decides the on-disk extension (P1 L4). `.m4v` is an mp4
 * container, and `mimeForExt('m4v')` is `video/mp4`, so `extForMime` can only
 * ever return `mp4` for it. Download must therefore store the file under the
 * canonical extension, or the next run would look for `<sha>.mp4` and
 * re-download forever.
 */
export function canonicalExt(ext: string): string {
  const lower = ext.toLowerCase().replace(/^\./, '');
  mimeForExt(lower); // throws on an unsupported extension
  return lower === 'm4v' ? 'mp4' : lower;
}

/** The canonical extension of a file path. */
export function canonicalExtOfPath(path: string): string {
  const ext = extname(path);
  if (ext === '') throw new Error(`File has no extension: ${path}`);
  return canonicalExt(ext);
}

/** Inverse of mimeForExt, for locating the local file of a stored row. */
export function extForMime(mimeType: string): string {
  const hit = Object.entries(MIME_BY_EXT).find(([, m]) => m === mimeType);
  if (!hit) throw new Error(`Unsupported video MIME type ${mimeType}`);
  return canonicalExt(hit[0]);
}

interface FfprobeJson {
  format?: { duration?: string };
  streams?: Array<{ codec_type?: string; width?: number; height?: number }>;
}

/** Parses `ffprobe -print_format json -show_format -show_streams` output. Pure, so it is unit-tested. */
export function parseFfprobe(json: string, ext: string): ProbeResult {
  const data = JSON.parse(json) as FfprobeJson;
  const seconds = Number(data.format?.duration);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new Error('ffprobe reported no positive duration');
  }
  const video = data.streams?.find((s) => s.codec_type === 'video');
  const width = video?.width && video.width > 0 ? video.width : null;
  const height = video?.height && video.height > 0 ? video.height : null;
  const paired = width !== null && height !== null;
  return {
    durationMs: Math.max(1, Math.round(seconds * 1000)),
    width: paired ? width : null,
    height: paired ? height : null,
    mimeType: mimeForExt(ext),
  };
}

export class FfprobeProber implements Prober {
  constructor(private readonly binary: string = 'ffprobe') {}

  async probe(path: string, signal?: AbortSignal): Promise<ProbeResult> {
    const { stdout } = await execa(
      this.binary,
      ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', path],
      { stdin: 'ignore', ...(signal ? { cancelSignal: signal } : {}), timeout: 60_000 },
    );
    return parseFfprobe(stdout, canonicalExtOfPath(path));
  }
}
