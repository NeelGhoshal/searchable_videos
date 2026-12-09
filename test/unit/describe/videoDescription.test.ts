import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  ASPECTS,
  CHECK_CODES,
  CONTENT_TYPES,
  POLARITIES,
  RECOMMENDATIONS,
  SCHEMA_VERSION,
  SEGMENT_KINDS,
  SPEAKER_ROLES,
  VideoDescription,
  aspectRows,
  denormalize,
  describeCacheKey,
  durationSecFromMs,
  formatPath,
  schemaCheckErrors,
  semanticChecks,
  videoDescriptionJsonSchema,
  type CheckCode,
} from '../../../src/schemas/videoDescription.js';
import { nth, validDescription } from './helpers.js';

const DURATION = 100;
const SHA = 'ab'.repeat(32);

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Independent copy of the ADR-002 A allowlist, so a silent widening of the contract fails here. */
const ALLOWED = new Set([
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
const FORBIDDEN = ['$ref', '$defs', '$schema', 'pattern', 'format', 'allOf', 'oneOf', 'const'];

function walk(node: unknown, visit: (n: Json, at: string) => void, at = '#'): void {
  if (!isObj(node)) return;
  visit(node, at);
  if (isObj(node.properties)) {
    for (const [k, v] of Object.entries(node.properties)) walk(v, visit, `${at}/${k}`);
  }
  if ('items' in node) walk(node.items, visit, `${at}/items`);
  if (Array.isArray(node.anyOf)) {
    node.anyOf.forEach((v, i) => {
      walk(v, visit, `${at}/anyOf/${i}`);
    });
  }
}

describe('videoDescriptionJsonSchema (C1)', () => {
  const schema = videoDescriptionJsonSchema();

  it('is a closed object with every field required and no root $schema', () => {
    expect(schema.$schema).toBeUndefined();
    expect(schema.type).toBe('object');
    expect(schema.additionalProperties).toBe(false);
    expect([...(schema.required as string[])].sort()).toEqual(
      Object.keys(VideoDescription.shape).sort(),
    );
  });

  it('uses only allowlisted keywords, with anyOf only as [T, null] and closed objects', () => {
    const seen = new Set<string>();
    walk(schema, (node, at) => {
      for (const key of Object.keys(node)) {
        seen.add(key);
        expect(ALLOWED.has(key), `${at}: keyword ${key}`).toBe(true);
      }
      if (node.type === 'object') expect(node.additionalProperties, at).toBe(false);
      if (isObj(node.properties)) {
        expect([...(node.required as string[])].sort(), at).toEqual(
          Object.keys(node.properties).sort(),
        );
      }
      if (Array.isArray(node.anyOf)) {
        expect(node.anyOf, at).toHaveLength(2);
        expect(node.anyOf[1], at).toEqual({ type: 'null' });
      }
    });
    for (const key of FORBIDDEN) expect(seen.has(key), key).toBe(false);
  });

  it('is nullable on exactly the six contract fields', () => {
    const nullable: string[] = [];
    walk(schema, (node, at) => {
      if (Array.isArray(node.anyOf)) nullable.push(at);
    });
    expect(nullable.sort()).toEqual(
      [
        '#/products/items/brand',
        '#/products/items/modelNumber',
        '#/products/items/priceMentioned',
        '#/transcriptHighlights/items/speaker',
        '#/verdict/score10',
        '#/sponsorship/sponsor',
      ].sort(),
    );
  });

  it('carries the enums, the limits and the summary range in the schema', () => {
    const props = schema.properties as Record<string, Json>;
    expect(props.summary).toMatchObject({ type: 'string', minLength: 300, maxLength: 1500 });
    expect(props.contentType?.enum).toEqual([...CONTENT_TYPES]);
    expect(props.complaints).toMatchObject({ type: 'array', maxItems: 15 });
    expect(props.segments).toMatchObject({ maxItems: 20 });
    expect(props.aspectSentiments).toMatchObject({ maxItems: 13 });
    const aspectItem = (props.aspectSentiments?.items as Json).properties as Record<string, Json>;
    expect(aspectItem.aspect?.enum).toEqual([...ASPECTS]);
    expect(aspectItem.polarity?.enum).toEqual([...POLARITIES]);
    expect(aspectItem.intensity).toMatchObject({ minimum: 1, maximum: 5 });
    const verdict = props.verdict?.properties as Record<string, Json>;
    expect(verdict.recommendation?.enum).toEqual([...RECOMMENDATIONS]);
    const seg = (props.segments?.items as Json).properties as Record<string, Json>;
    expect(seg.kind?.enum).toEqual([...SEGMENT_KINDS]);
    const spk = (props.speakers?.items as Json).properties as Record<string, Json>;
    expect(spk.role?.enum).toEqual([...SPEAKER_ROLES]);
  });

  it('matches the committed snapshot (any change bumps SCHEMA_VERSION)', () => {
    expect(SCHEMA_VERSION).toBe('1');
    expect(schema).toMatchSnapshot();
  });

  it('returns a fresh copy on every call', () => {
    const a = videoDescriptionJsonSchema();
    (a.properties as Json).title = 'mutated';
    delete a.required;
    const b = videoDescriptionJsonSchema();
    expect(b).toEqual(schema);
    expect(b).not.toBe(a);
  });

  it('round-trips: the schema rebuilt from the emitted JSON Schema agrees with zod', () => {
    const rebuilt = z.fromJSONSchema(videoDescriptionJsonSchema());
    const good = validDescription();
    expect(VideoDescription.safeParse(good).success).toBe(true);
    expect(rebuilt.safeParse(good).success).toBe(true);

    const bad: Array<[string, unknown]> = [
      ['unknown key', { ...good, extra: 1 }],
      ['missing key', Object.fromEntries(Object.entries(good).filter(([k]) => k !== 'title'))],
      ['bad enum', { ...good, contentType: 'podcast' }],
      ['null on a non-nullable field', { ...good, title: null }],
      ['negative startSec', { ...good, onScreenText: [{ text: 'x', startSec: -1 }] }],
      [
        'intensity 6',
        { ...good, aspectSentiments: [{ ...good.aspectSentiments[0], intensity: 6 }] },
      ],
      ['too many topics', { ...good, topics: Array.from({ length: 11 }, () => 't') }],
      ['short summary', { ...good, summary: 'too short' }],
    ];
    for (const [name, doc] of bad) {
      expect(VideoDescription.safeParse(doc).success, `zod: ${name}`).toBe(false);
      expect(rebuilt.safeParse(doc).success, `rebuilt: ${name}`).toBe(false);
    }
  });

  it('accepts every nullable field as null', () => {
    const d = validDescription({
      verdict: { recommendation: 'unclear', score10: null, audience: 'Unclear.' },
      sponsorship: { sponsored: false, sponsor: null },
      transcriptHighlights: [{ quote: 'q', startSec: 1, speaker: null }],
      products: [
        {
          name: 'x',
          brand: null,
          category: 'earbuds',
          modelNumber: null,
          isPrimary: true,
          priceMentioned: null,
        },
      ],
    });
    expect(VideoDescription.safeParse(d).success).toBe(true);
  });
});

describe('describeCacheKey and durationSecFromMs (C1)', () => {
  const parts = {
    contentSha256: SHA,
    model: 'gemini-4-neon',
    promptVersion: 'describe.v1',
    schemaVersion: '1',
  };

  it('is a stable sha256 over the four parts, newline-joined', () => {
    const key = describeCacheKey(parts);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(describeCacheKey({ ...parts })).toBe(key);
  });

  it('changes with each part', () => {
    const key = describeCacheKey(parts);
    expect(describeCacheKey({ ...parts, contentSha256: 'cd'.repeat(32) })).not.toBe(key);
    expect(describeCacheKey({ ...parts, model: 'gemini-3-flash-preview' })).not.toBe(key);
    expect(describeCacheKey({ ...parts, promptVersion: 'describe.v2' })).not.toBe(key);
    expect(describeCacheKey({ ...parts, schemaVersion: '2' })).not.toBe(key);
  });

  it('strips a models/ prefix and rejects malformed parts', () => {
    expect(describeCacheKey({ ...parts, model: 'models/gemini-4-neon' })).toBe(
      describeCacheKey(parts),
    );
    expect(() => describeCacheKey({ ...parts, contentSha256: 'XYZ' })).toThrow();
    expect(() => describeCacheKey({ ...parts, model: '' })).toThrow();
    expect(() => describeCacheKey({ ...parts, promptVersion: 'a b' })).toThrow();
  });

  it('durationSecFromMs is ceil(ms / 1000) and rejects non-positive input', () => {
    expect(durationSecFromMs(1)).toBe(1);
    expect(durationSecFromMs(1000)).toBe(1);
    expect(durationSecFromMs(1001)).toBe(2);
    expect(durationSecFromMs(99_200)).toBe(100);
    expect(() => durationSecFromMs(0)).toThrow(RangeError);
    expect(() => durationSecFromMs(1.5)).toThrow(RangeError);
  });
});

describe('semanticChecks S1–S6 (C1)', () => {
  const codes = (d = validDescription(), dur = DURATION): CheckCode[] =>
    semanticChecks(d, dur).map((e) => e.code);

  it('passes a good description', () => {
    expect(semanticChecks(validDescription(), DURATION)).toEqual([]);
  });

  it('rejects a non-positive duration argument', () => {
    expect(() => semanticChecks(validDescription(), 0)).toThrow(RangeError);
  });

  it('S1: durationSec mismatch', () => {
    expect(codes(validDescription({ durationSec: 90 }))).toEqual(['S1']);
  });

  it('S1: a timestamp past the end, in every list that has one', () => {
    const d = validDescription();
    const cases: Array<[string, VideoDescription]> = [
      [
        'aspectSentiments[0].startSec',
        {
          ...d,
          aspectSentiments: [
            { ...nth(d.aspectSentiments, 0), startSec: 101 },
            ...d.aspectSentiments.slice(1),
          ],
        },
      ],
      [
        'complaints[0].startSec',
        { ...d, complaints: [{ ...nth(d.complaints, 0), startSec: 101 }] },
      ],
      [
        'praises[1].startSec',
        { ...d, praises: [nth(d.praises, 0), { ...nth(d.praises, 1), startSec: 101 }] },
      ],
      [
        'transcriptHighlights[0].startSec',
        { ...d, transcriptHighlights: [{ ...nth(d.transcriptHighlights, 0), startSec: 101 }] },
      ],
      ['onScreenText[0].startSec', { ...d, onScreenText: [{ text: 'x', startSec: 101 }] }],
      [
        'segments[2].endSec',
        {
          ...d,
          segments: [
            nth(d.segments, 0),
            nth(d.segments, 1),
            { ...nth(d.segments, 2), endSec: 101 },
          ],
        },
      ],
    ];
    for (const [path, bad] of cases) {
      const errs = semanticChecks(bad, DURATION).filter((e) => e.code === 'S1');
      expect(
        errs.map((e) => e.path),
        path,
      ).toContain(path);
    }
    // The end of the video itself is allowed.
    expect(codes(validDescription({ onScreenText: [{ text: 'x', startSec: 100 }] }))).toEqual([]);
  });

  it('S2: startSec must be below endSec', () => {
    const d = validDescription({
      segments: [{ startSec: 10, endSec: 10, kind: 'intro', description: 'x' }],
    });
    expect(semanticChecks(d, DURATION)).toEqual([
      expect.objectContaining({ code: 'S2', path: 'segments[0].endSec' }),
    ]);
  });

  it('S2: segments must be ordered and must not overlap, and touching is fine', () => {
    const seg = (startSec: number, endSec: number) => ({
      startSec,
      endSec,
      kind: 'other' as const,
      description: 'x',
    });
    expect(codes(validDescription({ segments: [seg(0, 20), seg(10, 30)] }))).toEqual(['S2']);
    expect(codes(validDescription({ segments: [seg(30, 40), seg(0, 10)] }))).toEqual(['S2']);
    expect(codes(validDescription({ segments: [seg(0, 20), seg(20, 30)] }))).toEqual([]);
    expect(codes(validDescription({ segments: [] }))).toEqual([]);
  });

  it('S3: exactly one primary product', () => {
    const p = nth(validDescription().products, 0);
    expect(codes(validDescription({ products: [{ ...p, isPrimary: false }] }))).toEqual(['S3']);
    expect(codes(validDescription({ products: [p, { ...p, name: 'B' }] }))).toEqual(['S3']);
    expect(
      codes(validDescription({ products: [p, { ...p, name: 'B', isPrimary: false }] })),
    ).toEqual([]);
  });

  it('S4: empty products need qualityFlags.not_a_review', () => {
    const flags = validDescription().qualityFlags;
    expect(codes(validDescription({ products: [] }))).toEqual(['S4']);
    expect(
      codes(validDescription({ products: [], qualityFlags: { ...flags, not_a_review: true } })),
    ).toEqual([]);
  });

  it('S5: a complaint aspect needs a negative or mixed aspectSentiment', () => {
    const d = validDescription();
    const complaint = {
      text: 'Battery dies fast.',
      aspect: 'battery' as const,
      severity: 3,
      startSec: 61,
    };
    // battery is positive in the fixture
    expect(codes({ ...d, complaints: [...d.complaints, complaint] })).toEqual(['S5']);
    // mixed is accepted
    const mixed = d.aspectSentiments.map((a) =>
      a.aspect === 'battery' ? { ...a, polarity: 'mixed' as const } : a,
    );
    expect(
      codes({ ...d, aspectSentiments: mixed, complaints: [...d.complaints, complaint] }),
    ).toEqual([]);
    // missing entirely
    const without = d.aspectSentiments.filter((a) => a.aspect !== 'price');
    const errs = semanticChecks({ ...d, aspectSentiments: without }, DURATION);
    expect(errs).toEqual([expect.objectContaining({ code: 'S5', path: 'complaints[0].aspect' })]);
  });

  it('S6: aspectSentiments aspects are unique', () => {
    const d = validDescription();
    const dup = { ...nth(d.aspectSentiments, 1), startSec: 25 };
    const errs = semanticChecks({ ...d, aspectSentiments: [...d.aspectSentiments, dup] }, DURATION);
    expect(errs).toEqual([
      expect.objectContaining({ code: 'S6', path: 'aspectSentiments[3].aspect' }),
    ]);
  });

  it('reports several failures at once, each with a path and a message', () => {
    const d = validDescription({ durationSec: 90, products: [] });
    const errs = semanticChecks(d, DURATION);
    expect(errs.map((e) => e.code)).toEqual(['S1', 'S4']);
    for (const e of errs) {
      expect(CHECK_CODES).toContain(e.code);
      expect(e.message.length).toBeGreaterThan(0);
    }
  });
});

describe('schemaCheckErrors and formatPath (C1)', () => {
  it('formats paths', () => {
    expect(formatPath(['complaints', 2, 'aspect'])).toBe('complaints[2].aspect');
    expect(formatPath([])).toBe('');
    expect(formatPath([0, 'a'])).toBe('[0].a');
  });

  it('turns a zod error into schema check errors', () => {
    const r = VideoDescription.safeParse({
      ...validDescription(),
      contentType: 'podcast',
      summary: 'short',
    });
    expect(r.success).toBe(false);
    if (r.success) return;
    const errs = schemaCheckErrors(r.error);
    expect(errs.every((e) => e.code === 'schema')).toBe(true);
    expect(errs.map((e) => e.path).sort()).toEqual(['contentType', 'summary']);
  });
});

describe('denormalize and aspectRows (C1)', () => {
  it('takes brand and category from the primary product', () => {
    const d = validDescription();
    const second = {
      ...nth(d.products, 0),
      name: 'B',
      brand: 'Other',
      category: 'case',
      isPrimary: false,
    };
    expect(denormalize({ ...d, products: [second, nth(d.products, 0)] })).toEqual({
      brand: 'Acme',
      category: 'earbuds',
      contentType: 'review',
      recommendation: 'buy_with_caveats',
      sponsored: false,
    });
  });

  it('is null for brand and category without a primary product', () => {
    const d = validDescription({ products: [] });
    expect(denormalize(d)).toMatchObject({ brand: null, category: null });
  });

  it('builds one row per aspect in ASPECTS order, with complaint and praise counts', () => {
    const rows = aspectRows(validDescription());
    expect(rows.map((r) => r.aspect)).toEqual(['price', 'battery', 'sound']);
    expect(rows[0]).toEqual({
      aspect: 'price',
      polarity: 'negative',
      intensity: 4,
      startSec: 40,
      complaintCount: 1,
      praiseCount: 0,
    });
    expect(rows[2]).toMatchObject({ aspect: 'sound', polarity: 'positive', praiseCount: 1 });
  });

  it('throws on a duplicate aspect', () => {
    const d = validDescription();
    expect(() =>
      aspectRows({ ...d, aspectSentiments: [...d.aspectSentiments, nth(d.aspectSentiments, 0)] }),
    ).toThrow(/duplicate aspect/);
  });
});
