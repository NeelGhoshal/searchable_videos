import type { DescriptionInsert } from '../../../src/schemas/description.js';
import {
  SCHEMA_VERSION,
  describeCacheKey,
  type CheckError,
  type VideoDescription,
} from '../../../src/schemas/videoDescription.js';

/** A schema-valid, semantically valid description of a 60s video. */
export function makeDescription(overrides: Partial<VideoDescription> = {}): VideoDescription {
  return {
    title: 'Acme Buds Pro review: great battery, steep price',
    oneLiner: 'The Acme Buds Pro last all week but cost too much for what they are.',
    summary:
      'The reviewer tests the Acme Buds Pro earbuds for two weeks. Battery life is the standout, ' +
      'comfortably beating the competition, and the case charges quickly. The main complaint is the ' +
      'price: at 249 dollars the buds cost more than rivals with similar sound quality. Noise ' +
      'cancelling is average, and the companion app is fine. The verdict is to buy only on sale, ' +
      'because the battery is excellent but the value is poor at the list price.',
    language: 'en',
    durationSec: 60,
    contentType: 'review',
    products: [
      {
        name: 'Buds Pro',
        brand: 'Acme',
        category: 'earbuds',
        modelNumber: null,
        isPrimary: true,
        priceMentioned: { amount: 249, currency: 'USD' },
      },
    ],
    topics: ['earbuds', 'battery life'],
    aspectSentiments: [
      {
        aspect: 'price',
        polarity: 'negative',
        intensity: 4,
        evidence: 'Says 249 dollars is too much for these earbuds.',
        startSec: 42,
      },
      {
        aspect: 'battery',
        polarity: 'positive',
        intensity: 5,
        evidence: 'Gets through a full week on one charge.',
        startSec: 15,
      },
    ],
    complaints: [
      { text: 'Too expensive for the sound quality.', aspect: 'price', severity: 4, startSec: 42 },
    ],
    praises: [{ text: 'Battery lasts a week.', aspect: 'battery', severity: 5, startSec: 15 }],
    verdict: {
      recommendation: 'buy_with_caveats',
      score10: 7,
      audience: 'Commuters who value battery life.',
    },
    segments: [
      { startSec: 0, endSec: 20, kind: 'intro', description: 'Introduction and battery test.' },
      { startSec: 20, endSec: 60, kind: 'verdict', description: 'Price discussion and verdict.' },
    ],
    transcriptHighlights: [{ quote: 'It is just too expensive.', startSec: 42, speaker: 'Host' }],
    onScreenText: [{ text: 'Acme Buds Pro', startSec: 1 }],
    speakers: [{ label: 'Host', role: 'host' }],
    sponsorship: { sponsored: false, sponsor: null },
    qualityFlags: {
      no_speech: false,
      music_only: false,
      non_english: false,
      not_a_review: false,
      low_audio: false,
    },
    ...overrides,
  };
}

export const hex64 = (n: number): string => n.toString(16).padStart(64, '0');

export type InsertKind = 'ok' | 'repaired' | 'needs_review';

export interface InsertOptions {
  kind?: InsertKind;
  /** Seed for the video's content sha256. */
  sha?: number;
  model?: string;
  promptVersion?: string;
  description?: VideoDescription;
}

const S5_ERROR: CheckError = {
  code: 'S5',
  path: 'complaints[0].aspect',
  message: 'aspect "price" needs an aspectSentiments entry with polarity negative or mixed',
};

/** A valid DescriptionInsert whose cacheKey matches its parts. */
export function makeInsert(
  tenantId: string,
  videoId: string,
  opts: InsertOptions = {},
): DescriptionInsert {
  const kind = opts.kind ?? 'ok';
  const contentSha256 = hex64(opts.sha ?? 1);
  const model = opts.model ?? 'gemini-4-neon';
  const promptVersion = opts.promptVersion ?? 'describe.v1';
  const base = {
    tenantId,
    videoId,
    contentSha256,
    cacheKey: describeCacheKey({
      contentSha256,
      model,
      promptVersion,
      schemaVersion: SCHEMA_VERSION,
    }),
    model,
    modelVersion: 'gemini-4-neon-001',
    promptVersion,
    schemaVersion: SCHEMA_VERSION,
    costUsd: 0.0123,
    latencyMs: 4200,
  } as const;
  if (kind === 'needs_review') {
    return {
      ...base,
      status: 'needs_review',
      description: null,
      rawOutput: '{"title": "truncated',
      checkErrors: [{ code: 'schema', path: '', message: 'Unterminated string in JSON' }],
      firstSchemaValid: false,
      firstChecksPassed: null,
      repairAttempted: true,
    };
  }
  const description = opts.description ?? makeDescription();
  if (kind === 'repaired') {
    return {
      ...base,
      status: 'repaired',
      description,
      rawOutput: null,
      checkErrors: [S5_ERROR],
      firstSchemaValid: true,
      firstChecksPassed: false,
      repairAttempted: true,
    };
  }
  return {
    ...base,
    status: 'ok',
    description,
    rawOutput: null,
    checkErrors: [],
    firstSchemaValid: true,
    firstChecksPassed: true,
    repairAttempted: false,
  };
}
