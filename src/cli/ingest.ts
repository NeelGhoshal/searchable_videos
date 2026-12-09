/**
 * Ingest the videos in the manifest: download (yt-dlp <= 720p), sha256, ffprobe,
 * Files API upload (fallback: YouTube URL), and upsert into `videos`.
 * Run with: pnpm ingest [--manifest <path>] [--videos-dir <dir>]
 * Needs DATABASE_URL and GEMINI_API_KEY in .env.
 */
import { resolve } from 'node:path';
import { Command } from 'commander';
import { config } from '../config.js';
import { FfprobeProber } from '../ingest/probe.js';
import { YtDlpDownloader } from '../ingest/download.js';
import { loadManifest, toIngestRow } from '../ingest/manifest.js';
import { formatSummary, ingestAll } from '../ingest/orchestrator.js';
import { GeminiFilesUploader } from '../ingest/upload.js';
import { createFilesContext } from '../llm/files.js';
import { redactSecrets } from '../llm/logger.js';
import type { VideoStore } from '../schemas/video.js';

interface DbHandle {
  store: VideoStore;
  tenantId: string;
  close: () => Promise<void>;
}

/** Dynamic on purpose: the CLI file must typecheck before src/db exports the video store. */
async function openDb(): Promise<DbHandle> {
  const specifier = '../db/index.js';
  const mod = (await import(specifier)) as {
    createPgVideoStore?: () => VideoStore;
    MVP_TENANT_ID?: string;
    closeDatabase?: () => Promise<void>;
  };
  if (typeof mod.createPgVideoStore !== 'function' || typeof mod.MVP_TENANT_ID !== 'string') {
    throw new Error('src/db must export createPgVideoStore and MVP_TENANT_ID (P1 T1)');
  }
  return {
    store: mod.createPgVideoStore(),
    tenantId: mod.MVP_TENANT_ID,
    close: async () => {
      await mod.closeDatabase?.();
    },
  };
}

async function main(): Promise<number> {
  const program = new Command()
    .option('--manifest <path>', 'manifest CSV', 'data/manifest.csv')
    .option('--videos-dir <dir>', 'local video cache', 'data/videos')
    .parse();
  const opts = program.opts<{ manifest: string; videosDir: string }>();

  const env = config();
  if (!env.DATABASE_URL) throw new Error('DATABASE_URL is not set (run pnpm db:up and db:migrate)');
  const rows = (await loadManifest(resolve(opts.manifest))).map(toIngestRow);
  console.log(`ingest: ${rows.length} videos from ${opts.manifest}`);

  const controller = new AbortController();
  process.once('SIGINT', () => {
    controller.abort(new Error('interrupted'));
  });

  const db = await openDb();
  try {
    const videosDir = resolve(opts.videosDir);
    const summary = await ingestAll(rows, {
      store: db.store,
      downloader: new YtDlpDownloader({ videosDir }),
      prober: new FfprobeProber(),
      uploader: new GeminiFilesUploader(createFilesContext(env)),
      tenantId: db.tenantId,
      videosDir,
      signal: controller.signal,
      warn: (m) => {
        console.warn(`WARN ${redactSecrets(m)}`);
      },
    });
    for (const o of summary.outcomes) {
      if (o.status === 'failed')
        console.error(`FAILED ${o.videoKey}: ${redactSecrets(o.error ?? '')}`);
    }
    console.log(formatSummary(summary));
    return summary.failed > 0 ? 1 : 0;
  } finally {
    await db.close();
  }
}

main().then(
  (code) => {
    process.exit(code);
  },
  (err: unknown) => {
    console.error(redactSecrets(err instanceof Error ? err.message : String(err)));
    process.exit(1);
  },
);
