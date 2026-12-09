import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DescriptionInsert, DescriptionRecord } from '../../../src/schemas/description.js';
import { denormalize, describeCacheKey } from '../../../src/schemas/videoDescription.js';
import { hex64, makeDescription, makeInsert, type InsertKind } from './descriptionFixtures.js';

const tenantId = randomUUID();
const videoId = randomUUID();
const insert = (kind: InsertKind = 'ok') => makeInsert(tenantId, videoId, { kind });

function failsAt(
  input: unknown,
  path: string,
  schema: { safeParse(v: unknown): unknown } = DescriptionInsert,
) {
  const res = schema.safeParse(input) as {
    success: boolean;
    error?: { issues: { path: PropertyKey[] }[] };
  };
  expect(res.success).toBe(false);
  expect(res.error?.issues.map((i) => i.path.join('.'))).toContain(path);
}

describe('DescriptionInsert', () => {
  it('accepts a well-formed ok, repaired and needs_review row', () => {
    for (const kind of ['ok', 'repaired', 'needs_review'] as const) {
      expect(DescriptionInsert.safeParse(insert(kind)).success, kind).toBe(true);
    }
  });

  it('rejects unknown keys', () => {
    expect(DescriptionInsert.safeParse({ ...insert(), valid: true }).success).toBe(false);
  });

  it('requires a description unless needs_review', () => {
    const ok = insert();
    failsAt({ ...ok, description: null, rawOutput: 'x' }, 'description');
  });

  it('stores rawOutput exactly when description is null', () => {
    failsAt({ ...insert(), rawOutput: 'text' }, 'rawOutput');
    failsAt({ ...insert('needs_review'), rawOutput: null }, 'rawOutput');
  });

  it('ties firstChecksPassed to firstSchemaValid', () => {
    failsAt({ ...insert(), firstSchemaValid: false }, 'firstChecksPassed');
    failsAt({ ...insert('needs_review'), firstChecksPassed: false }, 'firstChecksPassed');
  });

  it('status is ok exactly when the first output passed everything', () => {
    failsAt({ ...insert(), status: 'repaired', repairAttempted: true }, 'status');
    failsAt({ ...insert('repaired'), status: 'ok' }, 'status');
    failsAt({ ...insert(), firstChecksPassed: false, checkErrors: [] }, 'status');
  });

  it('ok rows have no repair call; repaired rows have one', () => {
    failsAt({ ...insert(), repairAttempted: true }, 'repairAttempted');
    failsAt({ ...insert('repaired'), repairAttempted: false }, 'repairAttempted');
  });

  it('checkErrors is empty exactly when ok', () => {
    failsAt({ ...insert(), checkErrors: [{ code: 'S1', path: '', message: 'm' }] }, 'checkErrors');
    failsAt({ ...insert('repaired'), checkErrors: [] }, 'checkErrors');
    failsAt({ ...insert('needs_review'), checkErrors: [] }, 'checkErrors');
  });

  it('cacheKey must match describeCacheKey of the parts', () => {
    failsAt({ ...insert(), cacheKey: hex64(7) }, 'cacheKey');
    failsAt({ ...insert(), promptVersion: 'describe.v2' }, 'cacheKey');
    expect(
      DescriptionInsert.safeParse({
        ...insert(),
        cacheKey: describeCacheKey({
          contentSha256: hex64(1),
          model: 'models/gemini-4-neon',
          promptVersion: 'describe.v1',
          schemaVersion: '1',
        }),
      }).success,
    ).toBe(true);
  });

  it('rejects a models/ prefix, a bad schemaVersion and malformed hashes', () => {
    failsAt({ ...insert(), model: 'models/gemini-4-neon' }, 'model');
    failsAt({ ...insert(), schemaVersion: '2' }, 'schemaVersion');
    failsAt({ ...insert(), contentSha256: 'XYZ' }, 'contentSha256');
    failsAt({ ...insert(), cacheKey: 'abc' }, 'cacheKey');
  });

  it('rejects negative cost and non-integer or negative latency', () => {
    failsAt({ ...insert(), costUsd: -0.01 }, 'costUsd');
    failsAt({ ...insert(), latencyMs: -1 }, 'latencyMs');
    failsAt({ ...insert(), latencyMs: 1.5 }, 'latencyMs');
  });

  it('rejects a description that is not a valid VideoDescription', () => {
    const bad = { ...makeDescription(), summary: 'too short' };
    expect(DescriptionInsert.safeParse({ ...insert(), description: bad }).success).toBe(false);
  });
});

describe('DescriptionRecord', () => {
  const record = (kind: InsertKind = 'ok') => {
    const i = insert(kind);
    const denorm = i.description === null ? null : denormalize(i.description);
    return {
      ...i,
      id: randomUUID(),
      valid: kind !== 'needs_review',
      isCurrent: false,
      brand: denorm?.brand ?? null,
      category: denorm?.category ?? null,
      contentType: denorm?.contentType ?? null,
      recommendation: denorm?.recommendation ?? null,
      sponsored: denorm?.sponsored ?? null,
      createdAt: new Date('2026-12-09T00:00:00Z'),
    };
  };

  it('accepts a well-formed record of every status', () => {
    for (const kind of ['ok', 'repaired', 'needs_review'] as const) {
      expect(DescriptionRecord.safeParse(record(kind)).success, kind).toBe(true);
    }
  });

  it('inherits the insert rules', () => {
    failsAt({ ...record(), cacheKey: hex64(9) }, 'cacheKey', DescriptionRecord);
    failsAt({ ...record(), repairAttempted: true }, 'repairAttempted', DescriptionRecord);
  });

  it('requires valid = (status <> needs_review)', () => {
    failsAt({ ...record(), valid: false }, 'valid', DescriptionRecord);
    failsAt({ ...record('needs_review'), valid: true }, 'valid', DescriptionRecord);
  });

  it('requires the denormalized columns to equal denormalize(description)', () => {
    failsAt({ ...record(), brand: 'Other' }, 'brand', DescriptionRecord);
    failsAt({ ...record(), recommendation: 'skip' }, 'brand', DescriptionRecord);
    failsAt({ ...record('needs_review'), brand: 'Acme' }, 'brand', DescriptionRecord);
  });

  it('takes brand and category from the primary product, else null', () => {
    const noProducts = makeDescription({
      products: [],
      qualityFlags: {
        no_speech: false,
        music_only: false,
        non_english: false,
        not_a_review: true,
        low_audio: false,
      },
    });
    const i = makeInsert(tenantId, videoId, { description: noProducts });
    const r = {
      ...record(),
      description: noProducts,
      cacheKey: i.cacheKey,
      brand: null,
      category: null,
    };
    expect(DescriptionRecord.safeParse(r).success).toBe(true);
  });
});
