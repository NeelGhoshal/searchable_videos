import { z } from 'zod';
import { Sha256Hex } from './video.js';
import {
  CheckError,
  ContentType,
  Recommendation,
  SCHEMA_VERSION,
  VideoDescription,
  denormalize,
  describeCacheKey,
} from './videoDescription.js';

/**
 * P2 contract C3: `video_descriptions` rows and the DescriptionStore. See
 * docs/gates/P2.md (C2 is the table, `003_descriptions.sql`). Frozen at P2 T0
 * (2026-12-09). Changes need architect approval.
 *
 * - `createPgDescriptionStore()` in src/db (db-retrieval) and an in-memory
 *   store in src/describe (ingest-describe) implement DescriptionStore. Both
 *   follow the doc comments below, which are normative.
 * - The denormalized columns come from `denormalize()` and the
 *   `video_aspects` rows from `aspectRows()`, so the two stores agree.
 */

export const DESCRIPTION_STATUSES = ['ok', 'repaired', 'needs_review'] as const;
export const DescriptionStatus = z.enum(DESCRIPTION_STATUSES);
export type DescriptionStatus = z.infer<typeof DescriptionStatus>;

/** Requested model ID, for example `gemini-4-neon`, without the `models/` prefix. */
const ModelId = z.string().regex(/^(?!models\/)\S+$/, {
  error: 'expected a model ID without the models/ prefix',
});
const VersionTag = z.string().regex(/^\S+$/, {
  error: 'expected a non-empty version without whitespace',
});

const insertShape = {
  tenantId: z.uuid(),
  videoId: z.uuid(),
  /** `videos.content_sha256` of the described file. */
  contentSha256: Sha256Hex,
  /** `describeCacheKey(contentSha256, model, promptVersion, schemaVersion)`. */
  cacheKey: Sha256Hex,
  model: ModelId,
  /** `modelVersion` from the response (ADR-005 Risk 2). */
  modelVersion: z.string().min(1).nullable(),
  /** Front-matter `version:` of the prompt, for example `describe.v1`. */
  promptVersion: VersionTag,
  schemaVersion: z.literal(SCHEMA_VERSION),
  /**
   * - `ok`: the first output passed the schema and S1–S6.
   * - `repaired`: the first output failed, and the one repair call passed.
   * - `needs_review`: the final output failed, or the repair was refused by
   *   the budget guard. A first call that errors or is refused writes no row.
   */
  status: DescriptionStatus,
  /** The final output when it is schema-valid (with the probed durationSec), else null. */
  description: VideoDescription.nullable(),
  /** The final raw model text, stored exactly when `description` is null. */
  rawOutput: z.string().nullable(),
  /**
   * The errors of the most recent failing attempt: [] for `ok`, the first
   * attempt's errors for `repaired`, the final errors for `needs_review`.
   */
  checkErrors: z.array(CheckError),
  firstSchemaValid: z.boolean(),
  /** S1–S6 result of the first output; null when it was not schema-valid. */
  firstChecksPassed: z.boolean().nullable(),
  /** True when a `describe_repair` call was sent. */
  repairAttempted: z.boolean(),
  /** Describe + repair, from the ledger rows of this description. */
  costUsd: z.number().nonnegative(),
  /** Describe + repair wall clock, excluding queueing. */
  latencyMs: z.number().int().min(0).max(2_147_483_647),
};

const InsertBase = z.strictObject(insertShape);
type InsertFields = z.infer<typeof InsertBase>;

interface Rule<T> {
  path: string;
  error: string;
  ok: (d: T) => boolean;
}

const cacheKeyMatches = (d: InsertFields): boolean => {
  try {
    return d.cacheKey === describeCacheKey(d);
  } catch {
    return false;
  }
};

/** Mirrors the C2 CHECKs, plus the status rules that only zod enforces. */
const INSERT_RULES: readonly Rule<InsertFields>[] = [
  {
    path: 'description',
    error: 'description is required unless status is needs_review',
    ok: (d) => d.status === 'needs_review' || d.description !== null,
  },
  {
    path: 'rawOutput',
    error: 'rawOutput is stored exactly when description is null',
    ok: (d) => (d.description === null) === (d.rawOutput !== null),
  },
  {
    path: 'firstChecksPassed',
    error: 'firstChecksPassed is null exactly when the first output was not schema-valid',
    ok: (d) => d.firstSchemaValid === (d.firstChecksPassed !== null),
  },
  {
    path: 'status',
    error: 'status is ok exactly when the first output passed the schema and S1–S6',
    ok: (d) => (d.status === 'ok') === (d.firstSchemaValid && d.firstChecksPassed === true),
  },
  {
    path: 'repairAttempted',
    error: 'ok rows have no repair call and repaired rows have one',
    ok: (d) =>
      d.status === 'ok' ? !d.repairAttempted : d.status !== 'repaired' || d.repairAttempted,
  },
  {
    path: 'checkErrors',
    error: 'checkErrors is empty exactly when status is ok',
    ok: (d) => (d.status === 'ok') === (d.checkErrors.length === 0),
  },
  {
    path: 'cacheKey',
    error:
      'cacheKey must equal describeCacheKey(contentSha256, model, promptVersion, schemaVersion)',
    ok: cacheKeyMatches,
  },
];

export const DescriptionInsert = INSERT_RULES.reduce(
  (schema, r) => schema.refine(r.ok, { error: r.error, path: [r.path] }),
  InsertBase,
);
export type DescriptionInsert = z.infer<typeof DescriptionInsert>;

const recordShape = {
  id: z.uuid(),
  ...insertShape,
  /** `status <> 'needs_review'` (a generated column). */
  valid: z.boolean(),
  isCurrent: z.boolean(),
  /** Denormalized from `description` by `denormalize()`; all null when it is null. */
  brand: z.string().nullable(),
  category: z.string().nullable(),
  contentType: ContentType.nullable(),
  recommendation: Recommendation.nullable(),
  sponsored: z.boolean().nullable(),
  createdAt: z.date(),
};

const RecordBase = z.strictObject(recordShape);
type RecordFields = z.infer<typeof RecordBase>;

const denormalizedMatches = (r: RecordFields): boolean => {
  if (r.description === null) {
    return (
      r.brand === null &&
      r.category === null &&
      r.contentType === null &&
      r.recommendation === null &&
      r.sponsored === null
    );
  }
  const want = denormalize(r.description);
  return (
    r.brand === want.brand &&
    r.category === want.category &&
    r.contentType === want.contentType &&
    r.recommendation === want.recommendation &&
    r.sponsored === want.sponsored
  );
};

const RECORD_RULES: readonly Rule<RecordFields>[] = [
  {
    path: 'valid',
    error: "valid must equal status <> 'needs_review'",
    ok: (r) => r.valid === (r.status !== 'needs_review'),
  },
  {
    path: 'brand',
    error: 'the denormalized columns must equal denormalize(description), or all be null',
    ok: denormalizedMatches,
  },
];

export const DescriptionRecord = RECORD_RULES.reduce(
  (schema, r) => schema.refine(r.ok, { error: r.error, path: [r.path] }),
  INSERT_RULES.reduce(
    (schema, r) => schema.refine(r.ok, { error: r.error, path: [r.path] }),
    RecordBase,
  ),
);
export type DescriptionRecord = z.infer<typeof DescriptionRecord>;

export interface SaveOptions {
  /** Make the new row the video's current description (see `save`). */
  promote: boolean;
}

/**
 * Rows are tenant-scoped through `withTenant`. Every method returns records
 * that parse with DescriptionRecord.
 */
export interface DescriptionStore {
  /**
   * The row with this cache key, whatever its status, or null. Any row is a
   * cache hit: a `needs_review` row is not re-described until the prompt
   * version changes (CLAUDE.md rule 2).
   */
  findByCacheKey(tenantId: string, cacheKey: string): Promise<DescriptionRecord | null>;
  /** The video's `isCurrent` row, or null. */
  findCurrent(tenantId: string, videoId: string): Promise<DescriptionRecord | null>;
  /**
   * Every row for the video, current or not, newest `createdAt` first (ties
   * by id). The P2 side-by-side reads the `--no-promote` rows through this.
   */
  listForVideo(tenantId: string, videoId: string): Promise<DescriptionRecord[]>;
  /**
   * Validates with DescriptionInsert, sets the denormalized columns from
   * `denormalize(description)` (all null when it is null), inserts the row
   * with `isCurrent = false` and returns the stored record.
   * - Throws if the tenant already has a row with this `cacheKey` (the caller
   *   should have hit the cache), or if the video does not exist.
   * - With `promote`, in the same transaction: unset the video's current row,
   *   set the new row current, delete the video's `video_aspects` rows, and,
   *   when the new row is valid, insert `aspectRows(description)` for it. An
   *   invalid current row therefore leaves the video with no aspect rows.
   * - Without `promote`, nothing else changes.
   */
  save(d: DescriptionInsert, opts: SaveOptions): Promise<DescriptionRecord>;
  /**
   * Makes an existing row the video's current description (C3 amendment,
   * docs/gates/P2.md). One transaction with the same side effects as
   * `save({ promote: true })`: lock the row, unset the video's current row, set
   * this row current, replace the video's `video_aspects` (only when valid).
   * - Throws if the tenant has no row with this id (including one RLS hides).
   * - Already current: no writes; returns the record.
   * - No policy on model, prompt or status: an invalid row may be promoted.
   */
  promote(tenantId: string, descriptionId: string): Promise<DescriptionRecord>;
  /** Every `isCurrent` row for the tenant, ordered by videoId ascending. */
  listCurrent(tenantId: string): Promise<DescriptionRecord[]>;
}
