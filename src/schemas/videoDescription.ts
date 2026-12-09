import { createHash } from 'node:crypto';
import { z } from 'zod';
import { Sha256Hex } from './video.js';

/**
 * P2 contract C1: VideoDescription v1. See CLAUDE.md §5.1, ADR-002 Decision A
 * and docs/gates/P2.md. Frozen at P2 T0 (2026-12-09). Changes need architect
 * approval. Any change to the emitted JSON Schema, descriptions included, bumps
 * SCHEMA_VERSION, which also invalidates the describe cache.
 *
 * - The zod schema uses only constraints that JSON Schema can express (enum,
 *   min/max, minLength/maxLength, maxItems). "Schema-valid" therefore means
 *   valid against exactly what Gemini was given. Every cross-field rule is a
 *   semantic check (S1–S6 in `semanticChecks`).
 * - `.nullable()`, never `.optional()`. No unions, no recursion, closed objects.
 * - Every integer has explicit bounds (zod would otherwise emit ±2^53).
 * - All free text is in English, translated when needed.
 */

export const SCHEMA_VERSION = '1';

// ---------------------------------------------------------------------------
// Enums
// ---------------------------------------------------------------------------

export const ASPECTS = [
  'price',
  'value',
  'build_quality',
  'durability',
  'performance',
  'battery',
  'design',
  'usability',
  'software',
  'sound',
  'camera',
  'customer_service',
  'other',
] as const;
export const Aspect = z.enum(ASPECTS);
export type Aspect = z.infer<typeof Aspect>;

export const POLARITIES = ['positive', 'negative', 'mixed', 'neutral'] as const;
export const Polarity = z.enum(POLARITIES);
export type Polarity = z.infer<typeof Polarity>;

export const CONTENT_TYPES = [
  'review',
  'comparison',
  'unboxing',
  'long_term',
  'first_impressions',
  'sponsored_ad',
  'other',
] as const;
export const ContentType = z.enum(CONTENT_TYPES);
export type ContentType = z.infer<typeof ContentType>;

export const RECOMMENDATIONS = ['buy', 'buy_with_caveats', 'skip', 'unclear'] as const;
export const Recommendation = z.enum(RECOMMENDATIONS);
export type Recommendation = z.infer<typeof Recommendation>;

export const SEGMENT_KINDS = [
  'intro',
  'unboxing',
  'design',
  'features',
  'performance',
  'battery',
  'camera',
  'sound',
  'software',
  'comparison',
  'pricing',
  'verdict',
  'sponsor',
  'other',
] as const;
export const SegmentKind = z.enum(SEGMENT_KINDS);
export type SegmentKind = z.infer<typeof SegmentKind>;

export const SPEAKER_ROLES = ['host', 'guest', 'voiceover', 'other'] as const;
export const SpeakerRole = z.enum(SPEAKER_ROLES);
export type SpeakerRole = z.infer<typeof SpeakerRole>;

// ---------------------------------------------------------------------------
// VideoDescription v1
// ---------------------------------------------------------------------------

/** Upper bound for every timestamp and duration, in seconds (24h). */
export const MAX_SECONDS = 86_400;

const seconds = z.number().int().min(0).max(MAX_SECONDS);
const startSec = seconds.describe('Whole seconds from the start of the video, at most its length.');
const level = z.number().int().min(1).max(5);
const text = (maxLength: number) => z.string().min(1).max(maxLength);

const PriceMentioned = z.strictObject({
  amount: z.number().min(0).max(10_000_000),
  currency: z.string().length(3).describe('ISO-4217 code, for example USD or EUR.'),
});

export const Product = z.strictObject({
  name: text(120).describe('Product name as stated, without the brand.'),
  brand: text(60).nullable(),
  category: text(60).describe(
    'Generic lowercase category, for example earbuds, smartphone, laptop.',
  ),
  modelNumber: text(60).nullable(),
  isPrimary: z.boolean().describe('True for the one product the video is mainly about.'),
  priceMentioned: PriceMentioned.nullable().describe('A price stated in the video, else null.'),
});

export const AspectSentiment = z.strictObject({
  aspect: Aspect,
  polarity: Polarity,
  intensity: level.describe('1 = slight, 5 = very strong.'),
  evidence: text(300).describe('What the reviewer says or shows that supports this.'),
  startSec,
});

/** Shared by complaints and praises. */
export const Remark = z.strictObject({
  text: text(300),
  aspect: Aspect,
  severity: level.describe('1 = minor, 5 = major.'),
  startSec,
});

const Verdict = z.strictObject({
  recommendation: Recommendation,
  score10: z
    .number()
    .min(0)
    .max(10)
    .nullable()
    .describe('Score out of 10 if the reviewer gives one, else null.'),
  audience: text(300).describe('Who the reviewer says the product suits.'),
});

export const Segment = z.strictObject({
  startSec,
  endSec: seconds,
  kind: SegmentKind,
  description: text(400),
});

const TranscriptHighlight = z.strictObject({
  quote: text(300).describe('A key spoken line, in English (translated if needed).'),
  startSec,
  speaker: text(60).nullable().describe('A speakers[].label, or null when unclear.'),
});

const OnScreenText = z.strictObject({
  text: text(200).describe('Text shown on screen, in English (translated if needed).'),
  startSec,
});

const Speaker = z.strictObject({
  label: text(60).describe('For example Host or Guest 1.'),
  role: SpeakerRole,
});

const Sponsorship = z.strictObject({
  sponsored: z.boolean(),
  sponsor: text(100).nullable(),
});

const QualityFlags = z.strictObject({
  no_speech: z.boolean().describe('Nobody speaks.'),
  music_only: z.boolean().describe('The audio is only music.'),
  non_english: z.boolean().describe('The primary spoken language is not English.'),
  not_a_review: z
    .boolean()
    .describe('Not a review, comparison, unboxing or first look of a product.'),
  low_audio: z.boolean().describe('Speech is hard to make out.'),
});

export const VideoDescription = z.strictObject({
  title: text(150).describe('A descriptive English title.'),
  oneLiner: text(200).describe('One sentence: what the video is and its bottom line.'),
  summary: z
    .string()
    .min(300)
    .max(1500)
    .describe(
      '300 to 1500 characters: what was reviewed, the main praises and complaints, and the verdict.',
    ),
  language: z
    .string()
    .min(2)
    .max(35)
    .describe('BCP-47 code of the primary spoken language, for example en, de or pt-BR.'),
  durationSec: z.number().int().min(1).max(MAX_SECONDS).describe('Video length in whole seconds.'),
  contentType: ContentType,
  products: z
    .array(Product)
    .max(5)
    .describe('Exactly one has isPrimary. Empty only when qualityFlags.not_a_review is true.'),
  topics: z.array(text(60)).max(10).describe('Short topic tags.'),
  aspectSentiments: z
    .array(AspectSentiment)
    .max(13)
    .describe('At most one entry per aspect. Every complaint aspect is here as negative or mixed.'),
  complaints: z.array(Remark).max(15),
  praises: z.array(Remark).max(15),
  verdict: Verdict,
  segments: z
    .array(Segment)
    .max(20)
    .describe('In time order and not overlapping, each with startSec < endSec.'),
  transcriptHighlights: z.array(TranscriptHighlight).max(12),
  onScreenText: z.array(OnScreenText).max(20),
  speakers: z.array(Speaker).max(5),
  sponsorship: Sponsorship,
  qualityFlags: QualityFlags,
});
export type VideoDescription = z.infer<typeof VideoDescription>;
export type Product = z.infer<typeof Product>;
export type AspectSentiment = z.infer<typeof AspectSentiment>;
export type Remark = z.infer<typeof Remark>;
export type Segment = z.infer<typeof Segment>;

// ---------------------------------------------------------------------------
// JSON Schema for Gemini (`responseJsonSchema`)
// ---------------------------------------------------------------------------

/**
 * Keywords allowed in the emitted schema. `minLength`/`maxLength` are accepted
 * by Gemini but not enforced (stripped during request normalization), so zod
 * enforces them after the call. `anyOf` is allowed only as the nullable form
 * `[T, {type: 'null'}]`. No `$ref`, `$defs`, `pattern`, `format` or `allOf`.
 */
const GEMINI_KEYWORDS = new Set([
  'type',
  'description',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'minimum',
  'maximum',
  'minItems',
  'maxItems',
  'minLength',
  'maxLength',
  'anyOf',
]);

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const isNullSchema = (v: unknown): boolean =>
  isRecord(v) && Object.keys(v).length === 1 && v.type === 'null';

function assertGeminiSubset(node: unknown, at: string): void {
  if (!isRecord(node)) throw new Error(`${at}: expected a schema object`);
  for (const [key, value] of Object.entries(node)) {
    if (!GEMINI_KEYWORDS.has(key)) {
      throw new Error(`${at}: keyword "${key}" is outside the Gemini subset`);
    }
    if (key === 'properties') {
      if (!isRecord(value)) throw new Error(`${at}/properties: expected an object`);
      for (const [name, child] of Object.entries(value)) {
        assertGeminiSubset(child, `${at}/properties/${name}`);
      }
    } else if (key === 'items') {
      assertGeminiSubset(value, `${at}/items`);
    } else if (key === 'anyOf') {
      const options: unknown[] = Array.isArray(value) ? value : [];
      const [inner, nullOption] = options;
      if (
        options.length !== 2 ||
        !isNullSchema(nullOption) ||
        (isRecord(inner) && 'anyOf' in inner)
      ) {
        throw new Error(`${at}: anyOf is only allowed as [T, {type: "null"}]`);
      }
      assertGeminiSubset(inner, `${at}/anyOf/0`);
    } else if (key === 'additionalProperties' && value !== false) {
      throw new Error(`${at}: additionalProperties must be false`);
    }
  }
}

let jsonSchemaCache: Record<string, unknown> | undefined;

/**
 * `z.toJSONSchema(VideoDescription, {target: 'draft-2020-12'})` without the
 * root `$schema` annotation, checked against the Gemini keyword subset.
 * Returns a fresh copy on every call.
 */
export function videoDescriptionJsonSchema(): Record<string, unknown> {
  if (jsonSchemaCache === undefined) {
    const schema: Record<string, unknown> = {
      ...z.toJSONSchema(VideoDescription, { target: 'draft-2020-12' }),
    };
    delete schema.$schema;
    assertGeminiSubset(schema, '#');
    jsonSchemaCache = schema;
  }
  return structuredClone(jsonSchemaCache);
}

// ---------------------------------------------------------------------------
// Describe cache key (CLAUDE.md rule 2) and duration
// ---------------------------------------------------------------------------

export interface DescribeCacheKeyParts {
  contentSha256: string;
  /** Requested model ID. A leading `models/` is stripped. */
  model: string;
  promptVersion: string;
  schemaVersion: string;
}

const KEY_PART_RE = /^\S+$/;

/**
 * `sha256(contentSha256 \n model \n promptVersion \n schemaVersion)`, as hex.
 * Not `src/llm`'s `requestHashOf`: that hash includes the Files URI, which
 * changes on every re-upload. Throws on a malformed part.
 */
export function describeCacheKey(parts: DescribeCacheKeyParts): string {
  const contentSha256 = Sha256Hex.parse(parts.contentSha256);
  const model = parts.model.startsWith('models/')
    ? parts.model.slice('models/'.length)
    : parts.model;
  const rest = [model, parts.promptVersion, parts.schemaVersion];
  if (!rest.every((part) => KEY_PART_RE.test(part))) {
    throw new Error(
      'describeCacheKey: model, promptVersion and schemaVersion must be non-empty, without whitespace',
    );
  }
  return createHash('sha256')
    .update([contentSha256, ...rest].join('\n'))
    .digest('hex');
}

/** `ceil(durationMs / 1000)`. The ffprobe value overwrites the model's `durationSec`. */
export function durationSecFromMs(durationMs: number): number {
  if (!Number.isSafeInteger(durationMs) || durationMs <= 0) {
    throw new RangeError(`durationMs must be a positive integer, got ${durationMs}`);
  }
  return Math.ceil(durationMs / 1000);
}

// ---------------------------------------------------------------------------
// Check errors and semantic checks S1–S6
// ---------------------------------------------------------------------------

/** `schema` = JSON parse or zod failure; S1–S6 = semantic checks. */
export const CHECK_CODES = ['schema', 'S1', 'S2', 'S3', 'S4', 'S5', 'S6'] as const;
export const CheckCode = z.enum(CHECK_CODES);
export type CheckCode = z.infer<typeof CheckCode>;

export const CHECK_PATH_MAX = 300;
export const CHECK_MESSAGE_MAX = 1000;

/** One element of `video_descriptions.check_errors`. */
export const CheckError = z.strictObject({
  code: CheckCode,
  /** `formatPath` notation, for example `complaints[2].aspect`; '' = the whole document. */
  path: z.string().max(CHECK_PATH_MAX),
  message: z.string().min(1).max(CHECK_MESSAGE_MAX),
});
export type CheckError = z.infer<typeof CheckError>;

/** `['complaints', 2, 'aspect']` → `complaints[2].aspect`. */
export function formatPath(path: readonly PropertyKey[]): string {
  let out = '';
  for (const segment of path) {
    if (typeof segment === 'number') out += `[${segment}]`;
    else out += out === '' ? String(segment) : `.${String(segment)}`;
  }
  return out;
}

/** Zod issues as `schema` check errors, truncated to the CheckError limits. */
export function schemaCheckErrors(error: z.ZodError): CheckError[] {
  return error.issues.map((issue): CheckError => ({
    code: 'schema',
    path: formatPath(issue.path).slice(0, CHECK_PATH_MAX),
    message: issue.message.slice(0, CHECK_MESSAGE_MAX) || 'invalid value',
  }));
}

/**
 * S1–S6 on a schema-valid description. `durationSec` is the probed duration
 * (`durationSecFromMs`); callers overwrite `d.durationSec` with it first.
 * Returns [] when every check passes. Messages are written for the repair call.
 *
 * - S1: `d.durationSec` equals `durationSec`, and every timestamp is ≤ it.
 * - S2: each segment has startSec < endSec, and starts at or after the
 *   previous segment's endSec (ordered, no overlap).
 * - S3: a non-empty `products` has exactly one `isPrimary`.
 * - S4: an empty `products` requires `qualityFlags.not_a_review`.
 * - S5: every complaint's aspect is in `aspectSentiments` as negative or mixed.
 * - S6: `aspectSentiments` aspects are unique (the `video_aspects` PK).
 */
export function semanticChecks(d: VideoDescription, durationSec: number): CheckError[] {
  if (!Number.isSafeInteger(durationSec) || durationSec <= 0) {
    throw new RangeError(`durationSec must be a positive integer, got ${durationSec}`);
  }
  const errors: CheckError[] = [];
  const add = (code: CheckCode, path: string, message: string): void => {
    errors.push({ code, path, message });
  };

  // S1
  if (d.durationSec !== durationSec) {
    add(
      'S1',
      'durationSec',
      `durationSec is ${d.durationSec}, but the video is ${durationSec}s long`,
    );
  }
  const stamps: [string, number][] = [];
  for (const [i, a] of d.aspectSentiments.entries()) {
    stamps.push([`aspectSentiments[${i}].startSec`, a.startSec]);
  }
  for (const [i, c] of d.complaints.entries())
    stamps.push([`complaints[${i}].startSec`, c.startSec]);
  for (const [i, p] of d.praises.entries()) stamps.push([`praises[${i}].startSec`, p.startSec]);
  for (const [i, s] of d.segments.entries()) {
    stamps.push([`segments[${i}].startSec`, s.startSec], [`segments[${i}].endSec`, s.endSec]);
  }
  for (const [i, h] of d.transcriptHighlights.entries()) {
    stamps.push([`transcriptHighlights[${i}].startSec`, h.startSec]);
  }
  for (const [i, o] of d.onScreenText.entries()) {
    stamps.push([`onScreenText[${i}].startSec`, o.startSec]);
  }
  for (const [path, sec] of stamps) {
    if (sec > durationSec) {
      add('S1', path, `${sec}s is after the end of the video (${durationSec}s)`);
    }
  }

  // S2
  for (const [i, s] of d.segments.entries()) {
    if (s.startSec >= s.endSec) {
      add(
        'S2',
        `segments[${i}].endSec`,
        `endSec ${s.endSec} must be greater than startSec ${s.startSec}`,
      );
    }
    const prev = d.segments[i - 1];
    if (prev !== undefined && s.startSec < prev.endSec) {
      add(
        'S2',
        `segments[${i}].startSec`,
        `starts at ${s.startSec}s, before segments[${i - 1}] ends at ${prev.endSec}s; segments must be in time order and must not overlap`,
      );
    }
  }

  // S3, S4
  if (d.products.length > 0) {
    const primaries = d.products.filter((p) => p.isPrimary).length;
    if (primaries !== 1) {
      add('S3', 'products', `exactly one product must have isPrimary=true, found ${primaries}`);
    }
  } else if (!d.qualityFlags.not_a_review) {
    add('S4', 'products', 'products may be empty only when qualityFlags.not_a_review is true');
  }

  // S5
  const negative = new Set<Aspect>();
  for (const a of d.aspectSentiments) {
    if (a.polarity === 'negative' || a.polarity === 'mixed') negative.add(a.aspect);
  }
  for (const [i, c] of d.complaints.entries()) {
    if (!negative.has(c.aspect)) {
      add(
        'S5',
        `complaints[${i}].aspect`,
        `aspect "${c.aspect}" needs an aspectSentiments entry with polarity negative or mixed`,
      );
    }
  }

  // S6
  const firstIndex = new Map<Aspect, number>();
  for (const [i, a] of d.aspectSentiments.entries()) {
    const first = firstIndex.get(a.aspect);
    if (first === undefined) firstIndex.set(a.aspect, i);
    else {
      add(
        'S6',
        `aspectSentiments[${i}].aspect`,
        `aspect "${a.aspect}" already appears at aspectSentiments[${first}]; use one entry per aspect`,
      );
    }
  }

  return errors;
}

// ---------------------------------------------------------------------------
// Pure projections, shared by every DescriptionStore so that stores agree
// ---------------------------------------------------------------------------

/** The denormalized filter columns of `video_descriptions`. */
export interface DenormalizedColumns {
  /** From the first `isPrimary` product; null when there is none. */
  brand: string | null;
  category: string | null;
  contentType: ContentType;
  recommendation: Recommendation;
  sponsored: boolean;
}

export function denormalize(d: VideoDescription): DenormalizedColumns {
  const primary = d.products.find((p) => p.isPrimary);
  return {
    brand: primary?.brand ?? null,
    category: primary?.category ?? null,
    contentType: d.contentType,
    recommendation: d.verdict.recommendation,
    sponsored: d.sponsorship.sponsored,
  };
}

/** One `video_aspects` row, without the tenant, video and description ids. */
export interface AspectRow {
  aspect: Aspect;
  polarity: Polarity;
  intensity: number;
  startSec: number;
  /** Complaints with this aspect. */
  complaintCount: number;
  /** Praises with this aspect. */
  praiseCount: number;
}

/**
 * One row per `aspectSentiments` entry, in ASPECTS order. Only valid
 * descriptions get rows; throws on a duplicate aspect (S6).
 */
export function aspectRows(d: VideoDescription): AspectRow[] {
  const rows: AspectRow[] = [];
  const seen = new Set<Aspect>();
  for (const a of d.aspectSentiments) {
    if (seen.has(a.aspect)) {
      throw new Error(
        `aspectRows: duplicate aspect "${a.aspect}" (S6); the description is invalid`,
      );
    }
    seen.add(a.aspect);
    rows.push({
      aspect: a.aspect,
      polarity: a.polarity,
      intensity: a.intensity,
      startSec: a.startSec,
      complaintCount: d.complaints.filter((c) => c.aspect === a.aspect).length,
      praiseCount: d.praises.filter((p) => p.aspect === a.aspect).length,
    });
  }
  return rows.sort((x, y) => ASPECTS.indexOf(x.aspect) - ASPECTS.indexOf(y.aspect));
}
