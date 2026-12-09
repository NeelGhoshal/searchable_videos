import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import { BudgetGuard, type BudgetLimits } from '../../../src/llm/budget.js';
import type { LlmContext } from '../../../src/llm/generate.js';
import { InMemoryLedger } from '../../../src/llm/ledger.js';
import { createLogger } from '../../../src/llm/logger.js';
import type {
  GenerateRequest,
  LlmClient,
  LlmContents,
  RawGenerateResult,
} from '../../../src/llm/types.js';
import type { VideoDescription } from '../../../src/schemas/videoDescription.js';
import type { RemoteFile, VideoRecord } from '../../../src/schemas/video.js';

export const silentLogger: Logger = createLogger('silent');
export const TENANT = '3f2b8c1e-6d4a-4b7e-9a51-0c2d7e8f9a10';
export const NOW = Date.parse('2026-12-10T12:00:00Z');

const SUMMARY =
  'The reviewer tests the Acme Buds Pro earbuds for two weeks. The sound is praised as ' +
  'warm and detailed, and the battery lasts a full workday. The main complaints are the ' +
  'price, which the reviewer finds too high for what is offered, and a case that scratches ' +
  'easily. The reviewer recommends them only on sale and compares them with two cheaper rivals.';

/** A description that is schema-valid and passes S1–S6 for a 100s video. */
export function validDescription(over: Partial<VideoDescription> = {}): VideoDescription {
  return {
    title: 'Acme Buds Pro review: great sound, high price',
    oneLiner: 'Good sound and battery, but they cost too much.',
    summary: SUMMARY,
    language: 'en',
    durationSec: 100,
    contentType: 'review',
    products: [
      {
        name: 'Buds Pro',
        brand: 'Acme',
        category: 'earbuds',
        modelNumber: null,
        isPrimary: true,
        priceMentioned: { amount: 199, currency: 'USD' },
      },
    ],
    topics: ['earbuds', 'sound quality', 'price'],
    aspectSentiments: [
      {
        aspect: 'price',
        polarity: 'negative',
        intensity: 4,
        evidence: 'Too expensive.',
        startSec: 40,
      },
      {
        aspect: 'sound',
        polarity: 'positive',
        intensity: 4,
        evidence: 'Warm and detailed.',
        startSec: 20,
      },
      {
        aspect: 'battery',
        polarity: 'positive',
        intensity: 3,
        evidence: 'A full workday.',
        startSec: 60,
      },
    ],
    complaints: [
      { text: 'Costs too much for what it offers.', aspect: 'price', severity: 4, startSec: 40 },
    ],
    praises: [
      { text: 'Warm, detailed sound.', aspect: 'sound', severity: 4, startSec: 20 },
      { text: 'Lasts a full workday.', aspect: 'battery', severity: 3, startSec: 60 },
    ],
    verdict: { recommendation: 'buy_with_caveats', score10: 7, audience: 'Commuters on a sale.' },
    segments: [
      { startSec: 0, endSec: 15, kind: 'intro', description: 'Intro and unboxing.' },
      { startSec: 15, endSec: 50, kind: 'sound', description: 'Sound and price.' },
      { startSec: 50, endSec: 100, kind: 'verdict', description: 'Battery and verdict.' },
    ],
    transcriptHighlights: [{ quote: 'They cost too much.', startSec: 40, speaker: 'Host' }],
    onScreenText: [{ text: 'Acme Buds Pro', startSec: 2 }],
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
  };
}

/** A VideoRecord with a fresh Files API upload. `n` varies the key and the hash. */
export function makeVideo(
  n = 1,
  over: Partial<VideoRecord> = {},
  remote: RemoteFile | null = null,
): VideoRecord {
  const key = `vid${String(n).padStart(8, '0')}`;
  const hex = n.toString(16).padStart(2, '0');
  return {
    id: randomUUID(),
    tenantId: TENANT,
    externalKey: key,
    sourceUrl: `https://www.youtube.com/watch?v=${key}`,
    contentSha256: hex.repeat(32),
    bytes: 1000,
    durationMs: 99_200, // ceil -> 100s
    width: 1280,
    height: 720,
    mimeType: 'video/mp4',
    remote: remote ?? {
      backend: 'gemini_files',
      name: `files/${key.toLowerCase()}`,
      uri: `https://generativelanguage.googleapis.com/v1beta/files/${key.toLowerCase()}`,
      expiresAt: new Date(NOW + 40 * 3600_000),
    },
    createdAt: new Date(NOW - 3600_000),
    updatedAt: new Date(NOW - 3600_000),
    ...over,
  };
}

export const usage = (
  over: Partial<RawGenerateResult['usage']> = {},
): RawGenerateResult['usage'] => ({
  inputTokens: 12_000,
  inputAudioTokens: 0,
  outputTokens: 2_000,
  thinkingTokens: 500,
  cachedTokens: 0,
  ...over,
});

export const rawOf = (text: string, over: Partial<RawGenerateResult> = {}): RawGenerateResult => ({
  text,
  modelVersion: 'gemini-4-neon-001',
  finishReason: 'STOP',
  usage: usage(),
  ...over,
});

export const jsonOf = (d: VideoDescription): string => JSON.stringify(d);

export interface FakeLlm extends LlmClient {
  calls: GenerateRequest[];
  countCalls: LlmContents[];
}

/** Script entries are consumed per generate call: a result, or an Error to throw. */
export function fakeLlm(script: Array<RawGenerateResult | Error>, tokens = 10_000): FakeLlm {
  const calls: GenerateRequest[] = [];
  const countCalls: LlmContents[] = [];
  let i = 0;
  return {
    backend: 'gemini_api',
    calls,
    countCalls,
    generateContent: (req) => {
      calls.push(req);
      const next = script[Math.min(i++, script.length - 1)];
      if (next === undefined || next instanceof Error) {
        return Promise.reject(next ?? new Error('empty script'));
      }
      return Promise.resolve(next);
    },
    countTokens: (_model, contents) => {
      countCalls.push(contents);
      return Promise.resolve(tokens);
    },
    listModels: () => Promise.resolve(['gemini-4-neon']),
    modelExists: () => Promise.resolve(true),
  };
}

export function makeLlmCtx(
  client: LlmClient,
  limits: BudgetLimits = { runUsd: 8, dailyUsd: 20 },
): { ctx: LlmContext; ledger: InMemoryLedger } {
  const ledger = new InMemoryLedger();
  const ctx: LlmContext = {
    client,
    ledger,
    guard: new BudgetGuard(ledger, limits),
    logger: silentLogger,
    retry: { retries: 1, minTimeoutMs: 1, maxTimeoutMs: 2 },
  };
  return { ctx, ledger };
}

/** `list[i]`, failing the test instead of returning undefined. */
export function nth<T>(list: readonly T[], i: number): T {
  const item = list[i];
  if (item === undefined) throw new Error(`no element at index ${i}`);
  return item;
}
