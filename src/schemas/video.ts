import { z } from 'zod';

/**
 * P1 contracts C1 (manifest row) and C3 (videos). See docs/gates/P1.md.
 * Frozen at P1 T0 (2026-12-09). Changes need architect approval.
 *
 * C3 mirrors the `videos` table (C2, `002_videos.sql`). The local file is
 * `data/videos/<contentSha256>.<ext>`; that path is derived, never stored.
 */

// ---------------------------------------------------------------------------
// Shared primitives
// ---------------------------------------------------------------------------

/** YouTube video ID. Manifest `videoKey` = `videos.external_key` = qrels `videoKey` (ADR-004). */
export const VIDEO_KEY_RE = /^[A-Za-z0-9_-]{11}$/;
export const VideoKey = z.string().regex(VIDEO_KEY_RE, {
  error: 'expected an 11-character YouTube video ID',
});
export type VideoKey = z.infer<typeof VideoKey>;

export const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/, {
  error: 'expected 64 lowercase hex characters',
});

/**
 * The form ingest stores as `sourceUrl`, whatever form the manifest used
 * (`/shorts/` included). The `youtube_url` fallback passes it to Gemini as is.
 */
export function canonicalYoutubeUrl(videoKey: string): string {
  return `https://www.youtube.com/watch?v=${VideoKey.parse(videoKey)}`;
}

// ---------------------------------------------------------------------------
// C3: videos
// ---------------------------------------------------------------------------

const dimension = z.number().int().positive();
const MIME_TYPE_RE = /^[a-z]+\/[a-z0-9.+-]+$/;

/** ffprobe reports both or neither (audio-only streams have neither). */
const dimsPaired = (v: { width: number | null; height: number | null }): boolean =>
  (v.width === null) === (v.height === null);
const dimsPairedParams = {
  error: 'width and height must both be set or both be null',
  path: ['width'],
};

const videoInsertShape = {
  tenantId: z.uuid(),
  externalKey: VideoKey,
  /** `canonicalYoutubeUrl(externalKey)` for every P1 row. */
  sourceUrl: z.url({ protocol: /^https$/ }),
  /** Hash of the exact bytes on disk, computed in-stream. */
  contentSha256: Sha256Hex,
  /** File size on disk. bigint in Postgres; the pg store converts int8 to a safe integer. */
  bytes: z.number().int().positive(),
  /** From ffprobe. P2 uses `durationSec = ceil(durationMs / 1000)`. */
  durationMs: z.number().int().positive(),
  width: dimension.nullable(),
  height: dimension.nullable(),
  /** For example `video/mp4`. Sent to the Files API on upload. */
  mimeType: z.string().regex(MIME_TYPE_RE, { error: 'expected a lowercase MIME type' }),
};

export const VideoInsert = z.strictObject(videoInsertShape).refine(dimsPaired, dimsPairedParams);
export type VideoInsert = z.infer<typeof VideoInsert>;

export const REMOTE_BACKENDS = ['gemini_files', 'youtube_url', 'gcs'] as const;
export const RemoteBackend = z.enum(REMOTE_BACKENDS);
export type RemoteBackend = z.infer<typeof RemoteBackend>;

/** Files API resource name. */
const FILES_NAME_RE = /^files\/[^/\s]+$/;

/**
 * Where Gemini reads the video from.
 * - `gemini_files`: `name` is `files/<id>`, `uri` is the Files API URI and
 *   `expiresAt` is the Files API `expirationTime` (both required).
 * - `youtube_url`: upload fallback. `uri` is the video's `sourceUrl`; `name`
 *   and `expiresAt` are null.
 * - `gcs`: reserved for P8 (Vertex). `uri` is `gs://…`.
 */
export const RemoteFile = z
  .strictObject({
    backend: RemoteBackend,
    name: z.string().min(1).nullable(),
    uri: z.url(),
    expiresAt: z.date().nullable(),
  })
  .refine(
    (r) =>
      r.backend !== 'gemini_files' ||
      (r.name !== null && FILES_NAME_RE.test(r.name) && r.expiresAt !== null),
    { error: 'gemini_files needs name `files/<id>` and expiresAt', path: ['backend'] },
  )
  .refine((r) => r.backend !== 'youtube_url' || (r.name === null && r.expiresAt === null), {
    error: 'youtube_url has no name and no expiresAt',
    path: ['backend'],
  });
export type RemoteFile = z.infer<typeof RemoteFile>;

export const VideoRecord = z
  .strictObject({
    id: z.uuid(),
    ...videoInsertShape,
    /** null until the first upload attempt. Maps the four `remote_*` columns. */
    remote: RemoteFile.nullable(),
    createdAt: z.date(),
    updatedAt: z.date(),
  })
  .refine(dimsPaired, dimsPairedParams);
export type VideoRecord = z.infer<typeof VideoRecord>;

/**
 * Implemented by `createPgVideoStore()` in src/db (db-retrieval) and by an
 * in-memory store in src/ingest for unit tests. Both implementations must
 * follow the semantics below. Rows are tenant-scoped through `withTenant`.
 */
export interface VideoStore {
  /** The row, or null when it does not exist for this tenant. */
  findByExternalKey(tenantId: string, externalKey: string): Promise<VideoRecord | null>;
  /**
   * Validates with VideoInsert, then inserts or updates on
   * (tenant_id, external_key) and returns the stored record.
   * - An update overwrites every VideoInsert column and sets `updatedAt` to now.
   * - If `contentSha256` changed, `remote` is cleared (the uploaded file is
   *   stale). Otherwise `remote` is kept.
   * - Throws if another external_key in the tenant already has this
   *   contentSha256 (UNIQUE). Ingest reports that video as failed.
   */
  upsert(v: VideoInsert): Promise<VideoRecord>;
  /**
   * Validates with RemoteFile, writes all four `remote_*` columns and sets
   * `updatedAt` to now. Throws if no row matched.
   */
  setRemote(tenantId: string, videoId: string, remote: RemoteFile): Promise<void>;
  /** Every row for the tenant, ordered by externalKey ascending. */
  list(tenantId: string): Promise<VideoRecord[]>;
}

// ---------------------------------------------------------------------------
// C1: data/manifest.csv
// ---------------------------------------------------------------------------

/** The exact header row, in order. */
export const MANIFEST_COLUMNS = [
  'videoKey',
  'url',
  'brand',
  'product',
  'category',
  'language',
  'durationSec',
  'kind',
  'priceComplaint',
  'notes',
] as const;
export type ManifestColumn = (typeof MANIFEST_COLUMNS)[number];

/**
 * Composition rules checked by `pnpm manifest:check` over the parsed rows.
 * - Distinct brands and categories are counted on `trim().toLowerCase()`.
 * - Non-English means the primary language subtag is not `en`.
 * - `videoKey` must be unique across rows.
 * The duration bounds also apply per row (in ManifestRow) and to the
 * ffprobe duration at ingest.
 */
export const MANIFEST_RULES = {
  rows: 30,
  minDistinctBrands: 8,
  minDistinctCategories: 5,
  minNonEnglishRows: 1,
  minPriceComplaintRows: 3,
  adversarialRows: 2,
  minDurationSec: 30,
  maxDurationSec: 240,
} as const;

/** The two accepted URL forms, with no extra query parameters. Group 1 is the video ID. */
export const YOUTUBE_URL_RE =
  /^https:\/\/www\.youtube\.com\/(?:watch\?v=|shorts\/)([A-Za-z0-9_-]{11})$/;

/** Simplified BCP-47: `en`, `de`, `pt-BR`, `zh-Hant-TW`, `es-419`. */
const BCP47_RE = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

const durationSecRange = z
  .number()
  .int()
  .min(MANIFEST_RULES.minDurationSec)
  .max(MANIFEST_RULES.maxDurationSec);

/** Free text, trimmed; an empty cell becomes null. */
const textOrNull = z
  .string()
  .trim()
  .transform((s) => (s === '' ? null : s));

export const ManifestKind = z.enum(['review', 'adversarial']);
export type ManifestKind = z.infer<typeof ManifestKind>;

export const PriceComplaint = z.enum(['yes', 'no', 'unknown']);
export type PriceComplaint = z.infer<typeof PriceComplaint>;

/**
 * Parses ONE raw CSV record: keys are the header names and every cell is a
 * string. Structured cells must have no surrounding whitespace; free-text
 * cells are trimmed. Unknown columns are rejected.
 *
 * No leakage (C1): ingest reads only `ManifestIngestRow`. Describe, retrieval
 * and eval never read the annotation columns.
 */
export const ManifestRow = z
  .strictObject({
    videoKey: VideoKey,
    url: z.string().regex(YOUTUBE_URL_RE, {
      error: 'expected https://www.youtube.com/watch?v=<id> or https://www.youtube.com/shorts/<id>',
    }),
    brand: z.string().trim().min(1, { error: 'brand is required' }),
    product: textOrNull,
    category: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, {
      error: 'expected a lowercase kebab-case slug, for example `earbuds`',
    }),
    language: z.string().regex(BCP47_RE, { error: 'expected a BCP-47 code, for example `en`' }),
    durationSec: z
      .string()
      .regex(/^[1-9][0-9]*$/, { error: 'expected an integer number of seconds' })
      .transform((s) => Number(s))
      .pipe(durationSecRange),
    kind: ManifestKind,
    priceComplaint: PriceComplaint,
    notes: textOrNull,
  })
  .refine((r) => YOUTUBE_URL_RE.exec(r.url)?.[1] === r.videoKey, {
    error: 'url must point at videoKey',
    path: ['url'],
  });
export type ManifestRow = z.infer<typeof ManifestRow>;
/** The raw CSV record shape (all strings). */
export type ManifestRowInput = z.input<typeof ManifestRow>;
/** The only manifest fields ingest may read. */
export type ManifestIngestRow = Pick<ManifestRow, 'videoKey' | 'url' | 'durationSec'>;
