import { randomUUID } from 'node:crypto';
import { RemoteFile, VideoInsert, type VideoRecord, type VideoStore } from '../schemas/video.js';

/**
 * In-memory VideoStore for unit tests. Follows the C3 store semantics exactly
 * (see the doc comments in src/schemas/video.ts), as the Pg store must.
 */
export class InMemoryVideoStore implements VideoStore {
  private readonly rows = new Map<string, VideoRecord>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  private scoped(tenantId: string): VideoRecord[] {
    return [...this.rows.values()].filter((r) => r.tenantId === tenantId);
  }

  findByExternalKey(tenantId: string, externalKey: string): Promise<VideoRecord | null> {
    const hit = this.scoped(tenantId).find((r) => r.externalKey === externalKey);
    return Promise.resolve(hit ? structuredClone(hit) : null);
  }

  upsert(input: VideoInsert): Promise<VideoRecord> {
    try {
      const v = VideoInsert.parse(input);
      const rows = this.scoped(v.tenantId);
      const clash = rows.find(
        (r) => r.contentSha256 === v.contentSha256 && r.externalKey !== v.externalKey,
      );
      if (clash) {
        throw new Error(
          `content_sha256 ${v.contentSha256} already belongs to ${clash.externalKey} (UNIQUE tenant_id, content_sha256)`,
        );
      }
      const existing = rows.find((r) => r.externalKey === v.externalKey);
      const now = this.now();
      const record: VideoRecord = existing
        ? {
            ...existing,
            ...v,
            remote: existing.contentSha256 === v.contentSha256 ? existing.remote : null,
            updatedAt: now,
          }
        : { ...v, id: randomUUID(), remote: null, createdAt: now, updatedAt: now };
      this.rows.set(record.id, record);
      return Promise.resolve(structuredClone(record));
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
  }

  setRemote(tenantId: string, videoId: string, remote: RemoteFile): Promise<void> {
    try {
      const parsed = RemoteFile.parse(remote);
      const row = this.rows.get(videoId);
      if (row?.tenantId !== tenantId) throw new Error(`No video ${videoId} for tenant ${tenantId}`);
      this.rows.set(videoId, { ...row, remote: structuredClone(parsed), updatedAt: this.now() });
      return Promise.resolve();
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
  }

  list(tenantId: string): Promise<VideoRecord[]> {
    return Promise.resolve(
      this.scoped(tenantId)
        .sort((a, b) =>
          a.externalKey < b.externalKey ? -1 : a.externalKey > b.externalKey ? 1 : 0,
        )
        .map((r) => structuredClone(r)),
    );
  }
}
