import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryVideoStore } from '../../../src/ingest/memoryStore.js';
import { VideoInsert, type VideoRecord } from '../../../src/schemas/video.js';
import {
  VideoDescription,
  type Aspect,
  type Polarity,
} from '../../../src/schemas/videoDescription.js';

export const TENANT = '3f2b8c1e-6d4a-4b7e-9a51-0c2d7e8f9a10';

export async function makeGoldDir(): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'sv-gold-'));
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

const SUMMARY = [
  'The reviewer tests a pair of wireless earbuds for two weeks.',
  'Battery life and sound are praised, while the price is called too high for what the product offers.',
  'The case feels cheap, and the reviewer would only recommend the earbuds during a sale.',
  'The verdict is to buy with caveats, mainly for commuters who value battery life over price.',
].join(' ');

/** A valid v1 description; override any field. */
export function makeDescription(
  over: Partial<VideoDescription> = {},
  durationSec = 120,
): VideoDescription {
  return VideoDescription.parse({
    title: 'Earbuds review',
    oneLiner: 'Good sound, but too expensive.',
    summary: SUMMARY,
    language: 'en',
    durationSec,
    contentType: 'review',
    products: [
      {
        name: 'Buds 2',
        brand: 'Acme',
        category: 'earbuds',
        modelNumber: null,
        isPrimary: true,
        priceMentioned: { amount: 199, currency: 'USD' },
      },
    ],
    topics: ['earbuds'],
    aspectSentiments: [
      {
        aspect: 'price',
        polarity: 'negative',
        intensity: 4,
        evidence: 'Too pricey.',
        startSec: 10,
      },
      {
        aspect: 'battery',
        polarity: 'positive',
        intensity: 3,
        evidence: 'Lasts long.',
        startSec: 40,
      },
    ],
    complaints: [{ text: 'Too expensive.', aspect: 'price', severity: 4, startSec: 10 }],
    praises: [{ text: 'Great battery.', aspect: 'battery', severity: 3, startSec: 40 }],
    verdict: { recommendation: 'buy_with_caveats', score10: null, audience: 'Commuters.' },
    segments: [
      { startSec: 0, endSec: 60, kind: 'intro', description: 'Overview.' },
      { startSec: 60, endSec: 120, kind: 'verdict', description: 'Verdict.' },
    ],
    transcriptHighlights: [],
    onScreenText: [],
    speakers: [{ label: 'Host', role: 'host' }],
    sponsorship: { sponsored: false, sponsor: null },
    qualityFlags: {
      no_speech: false,
      music_only: false,
      non_english: false,
      not_a_review: false,
      low_audio: false,
    },
    ...over,
  });
}

/** A description with exactly these aspect polarities and complaint (aspect, startSec) pairs. */
export function describeWith(
  aspects: Array<[Aspect, Polarity]>,
  complaints: Array<[Aspect, number]>,
): VideoDescription {
  return makeDescription({
    aspectSentiments: aspects.map(([aspect, polarity], i) => ({
      aspect,
      polarity,
      intensity: 3,
      evidence: 'Evidence.',
      startSec: i * 5,
    })),
    complaints: complaints.map(([aspect, startSec]) => ({
      text: `Complaint about ${aspect}.`,
      aspect,
      severity: 3,
      startSec,
    })),
    praises: [],
  });
}

export const VIDEO_KEY = 'GH2-Up8SLCc';

/** An ingested video with a Files API copy that expires in 40 hours. */
export async function ingestedVideo(
  store: InMemoryVideoStore,
  opts: {
    key?: string;
    durationMs?: number;
    remote?: boolean;
    expiresInMs?: number;
    sha?: string;
  } = {},
): Promise<VideoRecord> {
  const key = opts.key ?? VIDEO_KEY;
  const video = await store.upsert(
    VideoInsert.parse({
      tenantId: TENANT,
      externalKey: key,
      sourceUrl: `https://www.youtube.com/watch?v=${key}`,
      contentSha256: opts.sha ?? createHash('sha256').update(key).digest('hex'),
      bytes: 1000,
      durationMs: opts.durationMs ?? 119_400,
      width: 1280,
      height: 720,
      mimeType: 'video/mp4',
    }),
  );
  if (opts.remote === false) return video;
  await store.setRemote(TENANT, video.id, {
    backend: 'gemini_files',
    name: `files/${key.toLowerCase().replace(/[^a-z0-9]/g, '')}`,
    uri: `https://generativelanguage.googleapis.com/v1beta/files/${key}`,
    expiresAt: new Date(Date.now() + (opts.expiresInMs ?? 40 * 3600_000)),
  });
  const stored = await store.findByExternalKey(TENANT, key);
  if (stored === null) throw new Error('video vanished');
  return stored;
}
