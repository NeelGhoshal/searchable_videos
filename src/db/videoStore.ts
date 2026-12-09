import { sql, type Selectable } from 'kysely';
import { z } from 'zod';
import { RemoteFile, VideoInsert, VideoRecord, type VideoStore } from '../schemas/video.js';
import { withTenant } from './client.js';
import type { Videos } from './types.js';

const UUID = z.uuid();
const SHA_UNIQUE = 'videos_tenant_content_sha256_key';

/** Map a `videos` row to the C3 record. bytes is int8, returned by pg as a string. */
export function rowToVideoRecord(row: Selectable<Videos>): VideoRecord {
  const bytes = Number(row.bytes);
  if (!Number.isSafeInteger(bytes)) {
    throw new RangeError(`videos.bytes ${row.bytes} is not a safe integer`);
  }
  return VideoRecord.parse({
    id: row.id,
    tenantId: row.tenant_id,
    externalKey: row.external_key,
    sourceUrl: row.source_url,
    contentSha256: row.content_sha256,
    bytes,
    durationMs: row.duration_ms,
    width: row.width,
    height: row.height,
    mimeType: row.mime_type,
    remote:
      row.remote_backend === null
        ? null
        : {
            backend: row.remote_backend,
            name: row.remote_name,
            uri: row.remote_uri,
            expiresAt: row.remote_expires_at,
          },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function isUniqueViolation(err: unknown, constraint: string): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === '23505' &&
    (err as { constraint?: unknown }).constraint === constraint
  );
}

/**
 * Postgres-backed VideoStore (contract C3). Every call runs inside
 * `withTenant`, so RLS scopes the rows; a tenant id with no matching tenant
 * simply sees nothing.
 */
export function createPgVideoStore(): VideoStore {
  return {
    async findByExternalKey(tenantId, externalKey) {
      const row = await withTenant(tenantId, (trx) =>
        trx
          .selectFrom('videos')
          .selectAll()
          .where('external_key', '=', externalKey)
          .executeTakeFirst(),
      );
      return row ? rowToVideoRecord(row) : null;
    },

    async upsert(input) {
      const v = VideoInsert.parse(input);
      const insert = {
        tenant_id: v.tenantId,
        external_key: v.externalKey,
        source_url: v.sourceUrl,
        content_sha256: v.contentSha256,
        bytes: v.bytes,
        duration_ms: v.durationMs,
        width: v.width,
        height: v.height,
        mime_type: v.mimeType,
      };
      // One statement, so the sha comparison and the remote clear are atomic.
      // On the update path `videos.*` is the existing row, `excluded.*` the new one.
      const keepRemote = <T>(column: string) =>
        sql<T>`case when videos.content_sha256 = excluded.content_sha256
                    then videos.${sql.ref(column)} else null end`;
      try {
        const row = await withTenant(v.tenantId, (trx) =>
          trx
            .insertInto('videos')
            .values(insert)
            .onConflict((oc) =>
              oc.columns(['tenant_id', 'external_key']).doUpdateSet({
                source_url: (eb) => eb.ref('excluded.source_url'),
                content_sha256: (eb) => eb.ref('excluded.content_sha256'),
                bytes: (eb) => eb.ref('excluded.bytes'),
                duration_ms: (eb) => eb.ref('excluded.duration_ms'),
                width: (eb) => eb.ref('excluded.width'),
                height: (eb) => eb.ref('excluded.height'),
                mime_type: (eb) => eb.ref('excluded.mime_type'),
                remote_backend: keepRemote<string | null>('remote_backend'),
                remote_name: keepRemote<string | null>('remote_name'),
                remote_uri: keepRemote<string | null>('remote_uri'),
                remote_expires_at: keepRemote<Date | null>('remote_expires_at'),
                updated_at: sql<Date>`now()`,
              }),
            )
            .returningAll()
            .executeTakeFirstOrThrow(),
        );
        return rowToVideoRecord(row);
      } catch (err) {
        if (isUniqueViolation(err, SHA_UNIQUE)) {
          throw new Error(
            `upsert: content_sha256 ${v.contentSha256} already belongs to another video in this tenant (external_key ${v.externalKey})`,
            { cause: err },
          );
        }
        throw err;
      }
    },

    async setRemote(tenantId, videoId, remote) {
      const r = RemoteFile.parse(remote);
      const id = UUID.parse(videoId);
      const res = await withTenant(tenantId, (trx) =>
        trx
          .updateTable('videos')
          .set({
            remote_backend: r.backend,
            remote_name: r.name,
            remote_uri: r.uri,
            remote_expires_at: r.expiresAt,
            updated_at: sql<Date>`now()`,
          })
          .where('id', '=', id)
          .executeTakeFirst(),
      );
      if (res.numUpdatedRows === 0n) {
        throw new Error(`setRemote: no video ${id} for this tenant`);
      }
    },

    async list(tenantId) {
      const rows = await withTenant(tenantId, (trx) =>
        trx
          .selectFrom('videos')
          .selectAll()
          // Byte order, so it matches a JS string sort and the in-memory store
          // regardless of the database's default collation ('_' and case differ).
          .orderBy(sql`external_key collate "C"`, 'asc')
          .execute(),
      );
      return rows.map(rowToVideoRecord);
    },
  };
}
