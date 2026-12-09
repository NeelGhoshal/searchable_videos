import { describe, expect, it } from 'vitest';
import {
  ManifestParseError,
  checkComposition,
  manifestCounts,
  parseManifest,
  toIngestRow,
} from '../../../src/ingest/manifest.js';
import { MANIFEST_COLUMNS, MANIFEST_RULES, ManifestRow } from '../../../src/schemas/video.js';
import { manifestRecord } from './helpers.js';

const HEADER = MANIFEST_COLUMNS.join(',');
const line = (r: Record<string, string>): string =>
  MANIFEST_COLUMNS.map((c) => {
    const v = r[c] ?? '';
    return /[",\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v;
  }).join(',');
const csv = (...records: Array<Record<string, string>>): string =>
  `${HEADER}\n${records.map(line).join('\n')}\n`;

/** A manifest that satisfies every composition rule. */
function validRecords(): Array<Record<string, string>> {
  return Array.from({ length: 30 }, (_, i) => {
    const key = `vid${String(i).padStart(8, '0')}`;
    return manifestRecord({
      videoKey: key,
      url: `https://www.youtube.com/watch?v=${key}`,
      brand: `Brand ${i % 10}`,
      category: `cat-${i % 6}`,
      language: i === 0 ? 'de' : 'en',
      priceComplaint: i < 3 ? 'yes' : 'no',
      kind: i >= 28 ? 'adversarial' : 'review',
    });
  });
}

describe('ManifestRow schema', () => {
  it('parses a valid record and normalises cells', () => {
    const row = ManifestRow.parse(manifestRecord({ product: '  ', notes: ' hi ' }));
    expect(row.durationSec).toBe(90);
    expect(row.product).toBeNull();
    expect(row.notes).toBe('hi');
  });

  it.each([
    ['bad id length', { videoKey: 'short' }],
    ['url not pointing at the key', { url: 'https://www.youtube.com/watch?v=zzzzzzzzzz9' }],
    ['url with extra params', { url: 'https://www.youtube.com/watch?v=abcdefghij1&t=5' }],
    ['non-YouTube url', { url: 'https://example.com/watch?v=abcdefghij1' }],
    ['empty brand', { brand: ' ' }],
    ['non-kebab category', { category: 'True Wireless' }],
    ['bad language', { language: 'English' }],
    ['duration below 30', { durationSec: '29' }],
    ['duration above 240', { durationSec: '241' }],
    ['duration with leading zero', { durationSec: '090' }],
    ['unknown kind', { kind: 'ad' }],
    ['unknown priceComplaint', { priceComplaint: 'maybe' }],
    ['whitespace in a structured cell', { language: ' en' }],
  ])('rejects %s', (_name, over) => {
    expect(ManifestRow.safeParse(manifestRecord(over)).success).toBe(false);
  });

  it('accepts the shorts form and rejects unknown columns', () => {
    const shorts = manifestRecord({ url: 'https://www.youtube.com/shorts/abcdefghij1' });
    expect(ManifestRow.safeParse(shorts).success).toBe(true);
    expect(ManifestRow.safeParse({ ...manifestRecord(), extra: 'x' }).success).toBe(false);
  });

  it('allows video IDs that start with a dash', () => {
    const key = '-Rvwe41n4_M';
    const row = manifestRecord({ videoKey: key, url: `https://www.youtube.com/shorts/${key}` });
    expect(ManifestRow.safeParse(row).success).toBe(true);
  });
});

describe('parseManifest', () => {
  it('parses RFC 4180 quoting', () => {
    const rows = parseManifest(csv(manifestRecord({ notes: 'says "cheap", twice' })));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.notes).toBe('says "cheap", twice');
  });

  it('rejects a wrong or reordered header', () => {
    const swapped = ['url', 'videoKey', ...MANIFEST_COLUMNS.slice(2)].join(',');
    expect(() => parseManifest(`${swapped}\n`)).toThrow(ManifestParseError);
    expect(() => parseManifest('')).toThrow(/empty/);
  });

  it('reports every bad row with its line number', () => {
    const text = csv(
      manifestRecord(),
      manifestRecord({
        videoKey: 'bbbbbbbbbb2',
        url: 'https://www.youtube.com/watch?v=bbbbbbbbbb2',
        durationSec: '5',
      }),
    );
    try {
      parseManifest(text);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ManifestParseError);
      const issues = (err as ManifestParseError).issues;
      expect(issues[0]?.line).toBe(3);
      expect(issues[0]?.message).toMatch(/durationSec/);
    }
  });

  it('rejects duplicate videoKeys', () => {
    expect(() => parseManifest(csv(manifestRecord(), manifestRecord()))).toThrow(
      /duplicates line 2/,
    );
  });

  it('rejects rows with the wrong number of cells', () => {
    expect(() => parseManifest(`${HEADER}\nabc,def\n`)).toThrow(ManifestParseError);
  });

  it('hands ingest only videoKey, url and durationSec', () => {
    const row = parseManifest(csv(manifestRecord()))[0];
    expect(row).toBeDefined();
    expect(toIngestRow(row as ManifestRow)).toEqual({
      videoKey: 'abcdefghij1',
      url: 'https://www.youtube.com/watch?v=abcdefghij1',
      durationSec: 90,
    });
  });
});

describe('composition rules', () => {
  const rows = (): ManifestRow[] => parseManifest(csv(...validRecords()));

  it('passes a conforming manifest', () => {
    expect(checkComposition(rows())).toEqual([]);
    expect(manifestCounts(rows())).toEqual({
      rows: 30,
      distinctBrands: 10,
      distinctCategories: 6,
      nonEnglishRows: 1,
      priceComplaintRows: 3,
      adversarialRows: 2,
    });
  });

  it('requires exactly 30 rows', () => {
    expect(checkComposition(rows().slice(0, 29)).join()).toMatch(/exactly 30 rows, found 29/);
  });

  it('counts brands and categories case-insensitively', () => {
    const recs = validRecords().map((r, i) => ({ ...r, brand: i % 2 ? 'ACME' : ' acme ' }));
    // Whitespace in `brand` is trimmed by the schema, so both spellings are one brand.
    const out = checkComposition(parseManifest(csv(...recs)));
    expect(out.join()).toMatch(/distinct brands, found 1/);
  });

  it('treats the primary language subtag as the English test', () => {
    const recs = validRecords().map((r) => ({ ...r, language: 'en-GB' }));
    expect(checkComposition(parseManifest(csv(...recs))).join()).toMatch(/non-English/);
    const withDe = validRecords().map((r, i) => (i === 5 ? { ...r, language: 'de-AT' } : r));
    expect(checkComposition(parseManifest(csv(...withDe)))).toEqual([]);
  });

  it('flags missing price complaints and the wrong adversarial count', () => {
    const recs = validRecords().map((r) => ({ ...r, priceComplaint: 'no', kind: 'review' }));
    const out = checkComposition(parseManifest(csv(...recs))).join('\n');
    expect(out).toMatch(/priceComplaint=yes/);
    expect(out).toMatch(/exactly 2 kind=adversarial rows, found 0/);
  });

  it('exposes the frozen rule values', () => {
    expect(MANIFEST_RULES.rows).toBe(30);
  });
});
