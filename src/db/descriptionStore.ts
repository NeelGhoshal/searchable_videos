import type { Selectable } from 'kysely';
import { z } from 'zod';
import {
  DescriptionInsert,
  DescriptionRecord,
  type DescriptionStore,
} from '../schemas/description.js';
import { aspectRows, denormalize } from '../schemas/videoDescription.js';
import { withTenant } from './client.js';
import type { VideoDescriptions } from './types.js';

const UUID = z.uuid();
const CACHE_KEY_UNIQUE = 'video_descriptions_tenant_cache_key_key';
const VIDEO_FK = 'video_descriptions_video_fk';

/** Map a `video_descriptions` row to the C3 record. numeric is returned by pg as a string. */
export function rowToDescriptionRecord(row: Selectable<VideoDescriptions>): DescriptionRecord {
  const costUsd = Number(row.cost_usd);
  if (!Number.isFinite(costUsd)) {
    throw new RangeError(`video_descriptions.cost_usd ${row.cost_usd} is not a number`);
  }
  return DescriptionRecord.parse({
    id: row.id,
    tenantId: row.tenant_id,
    videoId: row.video_id,
    contentSha256: row.content_sha256,
    cacheKey: row.cache_key,
    model: row.model,
    modelVersion: row.model_version,
    promptVersion: row.prompt_version,
    schemaVersion: row.schema_version,
    status: row.status,
    valid: row.valid,
    description: row.description,
    rawOutput: row.raw_output,
    checkErrors: row.check_errors,
    firstSchemaValid: row.first_schema_valid,
    firstChecksPassed: row.first_checks_passed,
    repairAttempted: row.repair_attempted,
    costUsd,
    latencyMs: row.latency_ms,
    isCurrent: row.is_current,
    brand: row.brand,
    category: row.category,
    contentType: row.content_type,
    recommendation: row.recommendation,
    sponsored: row.sponsored,
    createdAt: row.created_at,
  });
}

function pgViolation(err: unknown, code: string, constraint: string): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === code &&
    (err as { constraint?: unknown }).constraint === constraint
  );
}

/**
 * Postgres-backed DescriptionStore (contract C3). Every call runs inside
 * `withTenant`, so RLS scopes the rows. The doc comments in
 * src/schemas/description.ts are normative.
 */
export function createPgDescriptionStore(): DescriptionStore {
  return {
    async findByCacheKey(tenantId, cacheKey) {
      const row = await withTenant(tenantId, (trx) =>
        trx
          .selectFrom('video_descriptions')
          .selectAll()
          .where('cache_key', '=', cacheKey)
          .executeTakeFirst(),
      );
      return row ? rowToDescriptionRecord(row) : null;
    },

    async findCurrent(tenantId, videoId) {
      const id = UUID.parse(videoId);
      const row = await withTenant(tenantId, (trx) =>
        trx
          .selectFrom('video_descriptions')
          .selectAll()
          .where('video_id', '=', id)
          .where('is_current', '=', true)
          .executeTakeFirst(),
      );
      return row ? rowToDescriptionRecord(row) : null;
    },

    async listForVideo(tenantId, videoId) {
      const id = UUID.parse(videoId);
      const rows = await withTenant(tenantId, (trx) =>
        trx
          .selectFrom('video_descriptions')
          .selectAll()
          .where('video_id', '=', id)
          .orderBy('created_at', 'desc')
          .orderBy('id', 'asc')
          .execute(),
      );
      return rows.map(rowToDescriptionRecord);
    },

    async save(input, opts) {
      const d = DescriptionInsert.parse(input);
      const denorm = d.description === null ? null : denormalize(d.description);
      const aspects = d.description === null ? [] : aspectRows(d.description);
      const valid = d.status !== 'needs_review';
      try {
        const row = await withTenant(d.tenantId, async (trx) => {
          if (opts.promote) {
            // Serialize concurrent promotions of the same video, so the partial
            // unique index on is_current never fires. A missing video is left
            // to the composite FK on insert.
            await trx
              .selectFrom('videos')
              .select('id')
              .where('id', '=', d.videoId)
              .forUpdate()
              .executeTakeFirst();
          }
          const inserted = await trx
            .insertInto('video_descriptions')
            .values({
              tenant_id: d.tenantId,
              video_id: d.videoId,
              content_sha256: d.contentSha256,
              cache_key: d.cacheKey,
              model: d.model,
              model_version: d.modelVersion,
              prompt_version: d.promptVersion,
              schema_version: d.schemaVersion,
              status: d.status,
              // pg would turn a JS array into a Postgres array, so stringify both jsonb values.
              description: d.description === null ? null : JSON.stringify(d.description),
              raw_output: d.rawOutput,
              check_errors: JSON.stringify(d.checkErrors),
              first_schema_valid: d.firstSchemaValid,
              first_checks_passed: d.firstChecksPassed,
              repair_attempted: d.repairAttempted,
              cost_usd: d.costUsd,
              latency_ms: d.latencyMs,
              is_current: false,
              brand: denorm?.brand ?? null,
              category: denorm?.category ?? null,
              content_type: denorm?.contentType ?? null,
              recommendation: denorm?.recommendation ?? null,
              sponsored: denorm?.sponsored ?? null,
            })
            .returning('id')
            .executeTakeFirstOrThrow();

          if (opts.promote) {
            // Order matters: the old row must stop being current before the new one starts.
            await trx
              .updateTable('video_descriptions')
              .set({ is_current: false })
              .where('video_id', '=', d.videoId)
              .where('is_current', '=', true)
              .execute();
            await trx
              .updateTable('video_descriptions')
              .set({ is_current: true })
              .where('id', '=', inserted.id)
              .execute();
            await trx.deleteFrom('video_aspects').where('video_id', '=', d.videoId).execute();
            if (valid && aspects.length > 0) {
              await trx
                .insertInto('video_aspects')
                .values(
                  aspects.map((a) => ({
                    tenant_id: d.tenantId,
                    video_id: d.videoId,
                    description_id: inserted.id,
                    aspect: a.aspect,
                    polarity: a.polarity,
                    intensity: a.intensity,
                    start_sec: a.startSec,
                    complaint_count: a.complaintCount,
                    praise_count: a.praiseCount,
                  })),
                )
                .execute();
            }
          }
          return trx
            .selectFrom('video_descriptions')
            .selectAll()
            .where('id', '=', inserted.id)
            .executeTakeFirstOrThrow();
        });
        return rowToDescriptionRecord(row);
      } catch (err) {
        if (pgViolation(err, '23505', CACHE_KEY_UNIQUE)) {
          throw new Error(
            `save: this tenant already has a description with cacheKey ${d.cacheKey}; hit the cache instead`,
            { cause: err },
          );
        }
        if (pgViolation(err, '23503', VIDEO_FK)) {
          throw new Error(`save: no video ${d.videoId} for this tenant`, { cause: err });
        }
        throw err;
      }
    },

    async listCurrent(tenantId) {
      const rows = await withTenant(tenantId, (trx) =>
        trx
          .selectFrom('video_descriptions')
          .selectAll()
          .where('is_current', '=', true)
          .orderBy('video_id', 'asc')
          .execute(),
      );
      return rows.map(rowToDescriptionRecord);
    },
  };
}
