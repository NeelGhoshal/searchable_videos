import { randomUUID } from 'node:crypto';
import {
  DescriptionInsert,
  DescriptionRecord,
  type DescriptionStore,
  type SaveOptions,
} from '../schemas/description.js';
import type { VideoStore } from '../schemas/video.js';
import { aspectRows, denormalize, type AspectRow } from '../schemas/videoDescription.js';

/** One `video_aspects` row, as the in-memory store keeps it. */
export interface StoredAspect extends AspectRow {
  tenantId: string;
  videoId: string;
  descriptionId: string;
}

export interface InMemoryDescriptionStoreOptions {
  /** When given, `save` throws for a video that does not exist, as the FK does. */
  videos?: VideoStore;
  now?: () => Date;
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * In-memory DescriptionStore for unit tests. It follows the C3 semantics (the
 * doc comments in src/schemas/description.ts) and the C2 side effects: with
 * `promote`, the video's `video_aspects` rows are replaced in the same step,
 * from `aspectRows()`, and only when the new row is valid.
 */
export class InMemoryDescriptionStore implements DescriptionStore {
  private readonly rows = new Map<string, DescriptionRecord>();
  private readonly aspects = new Map<string, StoredAspect[]>();
  private readonly videos: VideoStore | undefined;
  private readonly now: () => Date;

  constructor(opts: InMemoryDescriptionStoreOptions = {}) {
    this.videos = opts.videos;
    this.now = opts.now ?? (() => new Date());
  }

  private scoped(tenantId: string): DescriptionRecord[] {
    return [...this.rows.values()].filter((r) => r.tenantId === tenantId);
  }

  findByCacheKey(tenantId: string, cacheKey: string): Promise<DescriptionRecord | null> {
    const hit = this.scoped(tenantId).find((r) => r.cacheKey === cacheKey);
    return Promise.resolve(hit ? structuredClone(hit) : null);
  }

  findCurrent(tenantId: string, videoId: string): Promise<DescriptionRecord | null> {
    const hit = this.scoped(tenantId).find((r) => r.videoId === videoId && r.isCurrent);
    return Promise.resolve(hit ? structuredClone(hit) : null);
  }

  listForVideo(tenantId: string, videoId: string): Promise<DescriptionRecord[]> {
    return Promise.resolve(
      this.scoped(tenantId)
        .filter((r) => r.videoId === videoId)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || compare(a.id, b.id))
        .map((r) => structuredClone(r)),
    );
  }

  async save(d: DescriptionInsert, opts: SaveOptions): Promise<DescriptionRecord> {
    const insert = DescriptionInsert.parse(d);
    if (this.scoped(insert.tenantId).some((r) => r.cacheKey === insert.cacheKey)) {
      throw new Error(
        `duplicate cacheKey ${insert.cacheKey} (UNIQUE tenant_id, cache_key); the caller should have hit the cache`,
      );
    }
    if (this.videos) {
      const known = (await this.videos.list(insert.tenantId)).some((v) => v.id === insert.videoId);
      if (!known) throw new Error(`no video ${insert.videoId} for tenant ${insert.tenantId}`);
    }
    const columns = insert.description
      ? denormalize(insert.description)
      : { brand: null, category: null, contentType: null, recommendation: null, sponsored: null };
    const record = DescriptionRecord.parse({
      ...insert,
      id: randomUUID(),
      valid: insert.status !== 'needs_review',
      isCurrent: false,
      ...columns,
      createdAt: this.now(),
    });
    this.rows.set(record.id, record);

    if (opts.promote) return structuredClone(this.makeCurrent(record));
    return structuredClone(record);
  }

  promote(tenantId: string, descriptionId: string): Promise<DescriptionRecord> {
    const row = this.rows.get(descriptionId);
    if (!row || row.tenantId !== tenantId) {
      return Promise.reject(new Error(`promote: no description ${descriptionId} for this tenant`));
    }
    if (row.isCurrent) return Promise.resolve(structuredClone(row));
    return Promise.resolve(structuredClone(this.makeCurrent(row)));
  }

  /** Shared by `save({ promote: true })` and `promote()`. */
  private makeCurrent(record: DescriptionRecord): DescriptionRecord {
    for (const [id, row] of this.rows) {
      if (row.tenantId === record.tenantId && row.videoId === record.videoId && row.isCurrent) {
        this.rows.set(id, { ...row, isCurrent: false });
      }
    }
    const current = { ...record, isCurrent: true };
    this.rows.set(record.id, current);
    this.aspects.delete(record.videoId);
    if (current.valid && current.description) {
      this.aspects.set(
        record.videoId,
        aspectRows(current.description).map((a) => ({
          ...a,
          tenantId: record.tenantId,
          videoId: record.videoId,
          descriptionId: record.id,
        })),
      );
    }
    return current;
  }

  listCurrent(tenantId: string): Promise<DescriptionRecord[]> {
    return Promise.resolve(
      this.scoped(tenantId)
        .filter((r) => r.isCurrent)
        .sort((a, b) => compare(a.videoId, b.videoId))
        .map((r) => structuredClone(r)),
    );
  }

  /** The `video_aspects` rows of a video (test seam; the Pg store has the table). */
  aspectsOf(videoId: string): StoredAspect[] {
    return structuredClone(this.aspects.get(videoId) ?? []);
  }
}
