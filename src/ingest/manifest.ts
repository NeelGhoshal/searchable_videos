/**
 * data/manifest.csv parser and composition check (P1 contract C1).
 * Ingest reads only `ManifestIngestRow`; the annotation columns are for the
 * composition check and never leave this module's callers (no leakage).
 */
import { readFile } from 'node:fs/promises';
import { parse } from 'csv-parse/sync';
import {
  MANIFEST_COLUMNS,
  MANIFEST_RULES,
  ManifestRow,
  type ManifestIngestRow,
} from '../schemas/video.js';

export interface ManifestIssue {
  /** 1-based CSV line (the header is line 1); null for file-level issues. */
  line: number | null;
  message: string;
}

export class ManifestParseError extends Error {
  constructor(readonly issues: ManifestIssue[]) {
    super(
      `Invalid manifest:\n${issues
        .map((i) => `  ${i.line === null ? 'file' : `line ${i.line}`}: ${i.message}`)
        .join('\n')}`,
    );
    this.name = 'ManifestParseError';
  }
}

/** Parses the CSV text. Throws ManifestParseError listing every problem. */
export function parseManifest(text: string): ManifestRow[] {
  let records: string[][];
  try {
    records = parse(text, {
      bom: true,
      skip_empty_lines: true,
      relax_column_count: false,
    });
  } catch (err) {
    throw new ManifestParseError([
      { line: null, message: err instanceof Error ? err.message : String(err) },
    ]);
  }
  const [header, ...body] = records;
  if (!header) throw new ManifestParseError([{ line: null, message: 'the file is empty' }]);
  if (header.join(',') !== MANIFEST_COLUMNS.join(',')) {
    throw new ManifestParseError([
      {
        line: 1,
        message: `header must be exactly: ${MANIFEST_COLUMNS.join(',')} (got: ${header.join(',')})`,
      },
    ]);
  }

  const issues: ManifestIssue[] = [];
  const rows: ManifestRow[] = [];
  const seen = new Map<string, number>();
  body.forEach((cells, i) => {
    // Line numbers assume one record per line, which holds unless a cell has a newline.
    const line = i + 2;
    const record = Object.fromEntries(MANIFEST_COLUMNS.map((c, j) => [c, cells[j] ?? '']));
    const parsed = ManifestRow.safeParse(record);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        issues.push({ line, message: `${issue.path.join('.') || 'row'}: ${issue.message}` });
      }
      return;
    }
    const first = seen.get(parsed.data.videoKey);
    if (first !== undefined) {
      issues.push({
        line,
        message: `videoKey ${parsed.data.videoKey} duplicates line ${first}`,
      });
      return;
    }
    seen.set(parsed.data.videoKey, line);
    rows.push(parsed.data);
  });
  if (issues.length > 0) throw new ManifestParseError(issues);
  return rows;
}

export async function loadManifest(path: string): Promise<ManifestRow[]> {
  return parseManifest(await readFile(path, 'utf8'));
}

/** The only fields ingest may read. */
export function toIngestRow(row: ManifestRow): ManifestIngestRow {
  return { videoKey: row.videoKey, url: row.url, durationSec: row.durationSec };
}

export interface ManifestCounts {
  rows: number;
  distinctBrands: number;
  distinctCategories: number;
  nonEnglishRows: number;
  priceComplaintRows: number;
  adversarialRows: number;
}

const norm = (s: string): string => s.trim().toLowerCase();

export function manifestCounts(rows: readonly ManifestRow[]): ManifestCounts {
  return {
    rows: rows.length,
    distinctBrands: new Set(rows.map((r) => norm(r.brand))).size,
    distinctCategories: new Set(rows.map((r) => norm(r.category))).size,
    nonEnglishRows: rows.filter((r) => r.language.split('-')[0]?.toLowerCase() !== 'en').length,
    priceComplaintRows: rows.filter((r) => r.priceComplaint === 'yes').length,
    adversarialRows: rows.filter((r) => r.kind === 'adversarial').length,
  };
}

/** Returns one message per violated composition rule; empty means the manifest is valid. */
export function checkComposition(rows: readonly ManifestRow[]): string[] {
  const c = manifestCounts(rows);
  const r = MANIFEST_RULES;
  const out: string[] = [];
  if (c.rows !== r.rows) out.push(`expected exactly ${r.rows} rows, found ${c.rows}`);
  if (c.distinctBrands < r.minDistinctBrands) {
    out.push(`expected >= ${r.minDistinctBrands} distinct brands, found ${c.distinctBrands}`);
  }
  if (c.distinctCategories < r.minDistinctCategories) {
    out.push(
      `expected >= ${r.minDistinctCategories} distinct categories, found ${c.distinctCategories}`,
    );
  }
  if (c.nonEnglishRows < r.minNonEnglishRows) {
    out.push(`expected >= ${r.minNonEnglishRows} non-English row, found ${c.nonEnglishRows}`);
  }
  if (c.priceComplaintRows < r.minPriceComplaintRows) {
    out.push(
      `expected >= ${r.minPriceComplaintRows} rows with priceComplaint=yes, found ${c.priceComplaintRows}`,
    );
  }
  if (c.adversarialRows !== r.adversarialRows) {
    out.push(
      `expected exactly ${r.adversarialRows} kind=adversarial rows, found ${c.adversarialRows}`,
    );
  }
  return out;
}
