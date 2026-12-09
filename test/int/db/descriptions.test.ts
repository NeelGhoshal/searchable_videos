import { randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  closeDatabase,
  createPgDescriptionStore,
  createPgVideoStore,
  withSystem,
  withTenant,
} from '../../../src/db/index.js';
import { aspectRows, ASPECTS } from '../../../src/schemas/videoDescription.js';
import { describeDescriptionStoreContract } from '../../unit/db/descriptionStoreContract.js';
import { hex64, makeDescription, makeInsert } from '../../unit/db/descriptionFixtures.js';
import { dropTenant, ownerPool, ownerTx, seedTenant, userUrl } from './helpers.js';

const owner = ownerPool();
const videos = createPgVideoStore();
const store = createPgDescriptionStore();
let a = '';
let b = '';

/** 11-char external key from a number, matching ^[A-Za-z0-9_-]{11}$. */
const keyOf = (n: number): string => `d${n.toString().padStart(10, '0')}`;

async function seedVideo(tenantId: string, sha: number): Promise<string> {
  const v = await videos.upsert({
    tenantId,
    externalKey: keyOf(sha),
    sourceUrl: `https://www.youtube.com/watch?v=${keyOf(sha)}`,
    contentSha256: hex64(sha),
    bytes: 1_000_000,
    durationMs: 60_000,
    width: 1280,
    height: 720,
    mimeType: 'video/mp4',
  });
  return v.id;
}

beforeAll(async () => {
  a = await seedTenant(owner, 'da');
  b = await seedTenant(owner, 'db');
});

afterAll(async () => {
  await dropTenant(owner, a);
  await dropTenant(owner, b);
  await owner.end();
  await closeDatabase();
});

describeDescriptionStoreContract('createPgDescriptionStore', {
  makeStore: () => store,
  seedVideo,
  tenants: () => ({ a, b }),
});

describe('migration 003', () => {
  it('is recorded after 001 and 002', async () => {
    const applied = await owner.query<{ name: string }>(
      'select name from pgmigrations order by id',
    );
    expect(applied.rows.slice(0, 3).map((r) => r.name)).toEqual([
      '001_init',
      '002_videos',
      '003_descriptions',
    ]);
  });

  it('adds UNIQUE(tenant_id, id) to videos', async () => {
    const res = await owner.query(
      "select 1 from pg_constraint where conname = 'videos_tenant_id_id_key' and contype = 'u'",
    );
    expect(res.rowCount).toBe(1);
  });

  it('derives valid from status (generated, not writable)', async () => {
    const videoId = await seedVideo(a, 5001);
    await expect(
      ownerTx(owner, a, (c) => rawInsert(c, a, videoId, { valid: false })),
    ).rejects.toMatchObject({ code: '428C9' });
    const ok = await store.save(makeInsert(a, videoId, { sha: 5001 }), { promote: false });
    const bad = await store.save(
      makeInsert(a, videoId, { sha: 5001, kind: 'needs_review', promptVersion: 'p2' }),
      {
        promote: false,
      },
    );
    expect([ok.valid, bad.valid]).toEqual([true, false]);
  });
});

// ---------------------------------------------------------------------------
// RLS: both new tenant tables
// ---------------------------------------------------------------------------

describe('RLS on video_descriptions and video_aspects', () => {
  let aVideo = '';
  let bVideo = '';
  let aDesc = '';
  let bDesc = '';

  beforeAll(async () => {
    aVideo = await seedVideo(a, 6001);
    bVideo = await seedVideo(b, 6002);
    aDesc = (await store.save(makeInsert(a, aVideo, { sha: 6001 }), { promote: true })).id;
    bDesc = (await store.save(makeInsert(b, bVideo, { sha: 6002 }), { promote: true })).id;
  });

  it.each(['video_descriptions', 'video_aspects'])(
    '%s: ENABLE + FORCE row level security',
    async (table) => {
      const res = await owner.query(
        'select relrowsecurity, relforcerowsecurity from pg_class where relname = $1',
        [table],
      );
      expect(res.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    },
  );

  it.each(['video_descriptions', 'video_aspects'])(
    '%s: a raw app_user connection with no tenant sees 0 rows',
    async (table) => {
      const pool = new pg.Pool({ connectionString: userUrl(), max: 1 });
      try {
        expect((await pool.query(`select 1 from ${table}`)).rowCount).toBe(0);
        await pool.query("select set_config('app.tenant_id', '', false)");
        expect((await pool.query(`select 1 from ${table}`)).rowCount).toBe(0);
      } finally {
        await pool.end();
      }
    },
  );

  it('withSystem sees 0 rows of either table', async () => {
    expect(
      await withSystem((trx) => trx.selectFrom('video_descriptions').select('id').execute()),
    ).toHaveLength(0);
    expect(
      await withSystem((trx) => trx.selectFrom('video_aspects').select('video_id').execute()),
    ).toHaveLength(0);
  });

  it('each tenant sees only its own rows (video_descriptions)', async () => {
    const seenA = await withTenant(a, (t) =>
      t.selectFrom('video_descriptions').select('id').execute(),
    );
    const seenB = await withTenant(b, (t) =>
      t.selectFrom('video_descriptions').select('id').execute(),
    );
    expect(seenA.map((r) => r.id)).toContain(aDesc);
    expect(seenA.map((r) => r.id)).not.toContain(bDesc);
    expect(seenB.map((r) => r.id)).toContain(bDesc);
    expect(seenB.map((r) => r.id)).not.toContain(aDesc);
  });

  it('each tenant sees only its own rows (video_aspects)', async () => {
    const seenA = await withTenant(a, (t) => t.selectFrom('video_aspects').selectAll().execute());
    const seenB = await withTenant(b, (t) => t.selectFrom('video_aspects').selectAll().execute());
    expect(seenA.length).toBeGreaterThan(0);
    expect(seenB.length).toBeGreaterThan(0);
    expect(seenA.every((r) => r.tenant_id === a)).toBe(true);
    expect(seenB.every((r) => r.tenant_id === b)).toBe(true);
  });

  it("tenant A cannot read B's rows by explicit id", async () => {
    expect(
      await withTenant(a, (t) =>
        t.selectFrom('video_descriptions').select('id').where('id', '=', bDesc).execute(),
      ),
    ).toHaveLength(0);
    expect(
      await withTenant(a, (t) =>
        t.selectFrom('video_aspects').select('aspect').where('video_id', '=', bVideo).execute(),
      ),
    ).toHaveLength(0);
    expect(await store.findCurrent(a, bVideo)).toBeNull();
    expect(await store.listForVideo(a, bVideo)).toEqual([]);
  });

  it("tenant A cannot update or delete B's rows (0 affected)", async () => {
    const upd = await withTenant(a, (t) =>
      t
        .updateTable('video_descriptions')
        .set({ is_current: false })
        .where('id', '=', bDesc)
        .executeTakeFirst(),
    );
    expect(upd.numUpdatedRows).toBe(0n);
    const del = await withTenant(a, (t) =>
      t.deleteFrom('video_aspects').where('video_id', '=', bVideo).executeTakeFirst(),
    );
    expect(del.numDeletedRows).toBe(0n);
    expect((await store.findCurrent(b, bVideo))?.id).toBe(bDesc);
    expect(
      await withTenant(b, (t) =>
        t.selectFrom('video_aspects').select('aspect').where('video_id', '=', bVideo).execute(),
      ),
    ).not.toHaveLength(0);
  });

  it('tenant A cannot insert rows claiming tenant B (WITH CHECK)', async () => {
    await expect(
      withTenant(a, (t) =>
        t
          .insertInto('video_aspects')
          .values({
            tenant_id: b,
            video_id: bVideo,
            description_id: bDesc,
            aspect: 'other',
            polarity: 'neutral',
            intensity: 1,
            start_sec: 0,
          })
          .execute(),
      ),
    ).rejects.toThrow(/row-level security/);
    await expect(
      withTenant(a, (t) =>
        sql`insert into video_descriptions (tenant_id, video_id, content_sha256, cache_key, model,
              prompt_version, schema_version, status, description, raw_output, first_schema_valid,
              first_checks_passed, repair_attempted, cost_usd, latency_ms)
            values (${b}, ${bVideo}, ${hex64(1)}, ${hex64(2)}, 'm', 'p', '1', 'ok', '{}'::jsonb, null,
              true, true, false, 0, 0)`.execute(t),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it('the composite FKs refuse cross-tenant parents even for the owner', async () => {
    // Description of tenant a pointing at a video of tenant b.
    await expect(ownerTx(owner, a, (c) => rawInsert(c, a, bVideo))).rejects.toMatchObject({
      constraint: 'video_descriptions_video_fk',
    });
    // Aspect row of tenant a pointing at tenant b's description.
    await expect(
      ownerTx(owner, a, (c) =>
        c.query(
          `insert into video_aspects (tenant_id, video_id, description_id, aspect, polarity, intensity, start_sec)
           values ($1, $2, $3, 'other', 'neutral', 1, 0)`,
          [a, aVideo, bDesc],
        ),
      ),
    ).rejects.toMatchObject({ constraint: 'video_aspects_description_fk' });
  });
});

// ---------------------------------------------------------------------------
// Grants
// ---------------------------------------------------------------------------

describe('grants for app_user', () => {
  let videoId = '';
  let descId = '';

  beforeAll(async () => {
    videoId = await seedVideo(a, 7001);
    descId = (await store.save(makeInsert(a, videoId, { sha: 7001 }), { promote: true })).id;
  });

  it('video_descriptions: may update is_current only, and never delete', async () => {
    await withTenant(a, (t) =>
      t
        .updateTable('video_descriptions')
        .set({ is_current: false })
        .where('id', '=', descId)
        .execute(),
    );
    await expect(
      withTenant(a, (t) =>
        t
          .updateTable('video_descriptions')
          .set({ status: 'ok', latency_ms: 1 })
          .where('id', '=', descId)
          .execute(),
      ),
    ).rejects.toThrow(/permission denied/);
    await expect(
      withTenant(a, (t) =>
        t.updateTable('video_descriptions').set({ cost_usd: 0 }).where('id', '=', descId).execute(),
      ),
    ).rejects.toThrow(/permission denied/);
    await expect(
      withTenant(a, (t) => sql`delete from video_descriptions where id = ${descId}`.execute(t)),
    ).rejects.toThrow(/permission denied/);
  });

  it('video_aspects: may delete but not update', async () => {
    await store.save(makeInsert(a, videoId, { sha: 7001, promptVersion: 'g2' }), { promote: true });
    await expect(
      withTenant(a, (t) =>
        t
          .updateTable('video_aspects')
          .set({ intensity: 1 })
          .where('video_id', '=', videoId)
          .execute(),
      ),
    ).rejects.toThrow(/permission denied/);
    const del = await withTenant(a, (t) =>
      t.deleteFrom('video_aspects').where('video_id', '=', videoId).executeTakeFirst(),
    );
    expect(del.numDeletedRows).toBe(2n);
  });
});

// ---------------------------------------------------------------------------
// CHECK, UNIQUE and FK constraints (raw SQL as app_owner)
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;

/** Insert a valid `ok` row, with column overrides. Each call gets a fresh cache_key. */
async function rawInsert(
  c: pg.PoolClient,
  tenantId: string,
  videoId: string,
  overrides: Row = {},
): Promise<void> {
  const row: Row = {
    tenant_id: tenantId,
    video_id: videoId,
    content_sha256: hex64(1),
    cache_key: randomBytes(32).toString('hex'),
    model: 'gemini-4-neon',
    prompt_version: 'describe.v1',
    schema_version: '1',
    status: 'ok',
    description: '{}',
    raw_output: null,
    check_errors: '[]',
    first_schema_valid: true,
    first_checks_passed: true,
    repair_attempted: false,
    cost_usd: 0,
    latency_ms: 0,
    ...overrides,
  };
  const cols = Object.keys(row);
  await c.query(
    `insert into video_descriptions (${cols.join(', ')}) values (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
    cols.map((k) => row[k]),
  );
}

describe('constraints on video_descriptions', () => {
  let videoId = '';

  beforeAll(async () => {
    videoId = await seedVideo(a, 8001);
  });

  it('accepts the base row', async () => {
    await expect(
      ownerTx(owner, a, async (c) => {
        await rawInsert(c, a, videoId);
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
  });

  const cases: [name: string, constraint: string, overrides: Row][] = [
    [
      'content_sha256 not hex64',
      'video_descriptions_content_sha256_hex',
      { content_sha256: 'XYZ' },
    ],
    ['cache_key not hex64', 'video_descriptions_cache_key_hex', { cache_key: 'A'.repeat(64) }],
    ['unknown status', 'video_descriptions_status_valid', { status: 'maybe' }],
    [
      'ok without a description',
      'video_descriptions_description_present',
      { description: null, raw_output: 'x' },
    ],
    [
      'description and raw_output both set',
      'video_descriptions_raw_output_iff_no_description',
      { raw_output: 'x' },
    ],
    [
      'needs_review with neither description nor raw_output',
      'video_descriptions_raw_output_iff_no_description',
      { status: 'needs_review', description: null, raw_output: null },
    ],
    [
      'first_schema_valid true with first_checks_passed null',
      'video_descriptions_first_checks_iff_schema_valid',
      { first_checks_passed: null },
    ],
    [
      'first_schema_valid false with first_checks_passed set',
      'video_descriptions_first_checks_iff_schema_valid',
      { first_schema_valid: false, first_checks_passed: false },
    ],
    ['negative cost', 'video_descriptions_cost_nonnegative', { cost_usd: -0.000001 }],
    ['negative latency', 'video_descriptions_latency_nonnegative', { latency_ms: -1 }],
    ['unknown content_type', 'video_descriptions_content_type_valid', { content_type: 'vlog' }],
    [
      'unknown recommendation',
      'video_descriptions_recommendation_valid',
      { recommendation: 'maybe' },
    ],
  ];

  it.each(cases)('rejects %s', async (_name, constraint, overrides) => {
    await expect(
      ownerTx(owner, a, (c) => rawInsert(c, a, videoId, overrides)),
    ).rejects.toMatchObject({ code: '23514', constraint });
  });

  it('accepts a needs_review row with raw_output and first_schema_valid false', async () => {
    await expect(
      ownerTx(owner, a, async (c) => {
        await rawInsert(c, a, videoId, {
          status: 'needs_review',
          description: null,
          raw_output: 'nope',
          first_schema_valid: false,
          first_checks_passed: null,
        });
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
  });

  it('accepts every content_type and recommendation value, and null', async () => {
    await expect(
      ownerTx(owner, a, async (c) => {
        for (const [ct, rec] of [
          ['review', 'buy'],
          ['comparison', 'buy_with_caveats'],
          ['unboxing', 'skip'],
          ['long_term', 'unclear'],
          ['first_impressions', null],
          ['sponsored_ad', null],
          ['other', null],
          [null, null],
        ]) {
          await rawInsert(c, a, videoId, { content_type: ct, recommendation: rec });
        }
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
  });

  it('enforces UNIQUE(tenant_id, cache_key)', async () => {
    const key = hex64(0xabc);
    await expect(
      ownerTx(owner, a, async (c) => {
        await rawInsert(c, a, videoId, { cache_key: key });
        await rawInsert(c, a, videoId, { cache_key: key });
      }),
    ).rejects.toMatchObject({
      code: '23505',
      constraint: 'video_descriptions_tenant_cache_key_key',
    });
  });

  it('allows at most one current row per video', async () => {
    await expect(
      ownerTx(owner, a, async (c) => {
        await rawInsert(c, a, videoId, { is_current: true });
        await rawInsert(c, a, videoId, { is_current: true });
      }),
    ).rejects.toMatchObject({ code: '23505', constraint: 'video_descriptions_one_current_idx' });
  });

  it('refuses a description for a video that does not exist', async () => {
    await expect(ownerTx(owner, a, (c) => rawInsert(c, a, randomUUID()))).rejects.toMatchObject({
      code: '23503',
      constraint: 'video_descriptions_video_fk',
    });
  });
});

describe('constraints on video_aspects', () => {
  let videoId = '';
  let descId = '';

  beforeAll(async () => {
    videoId = await seedVideo(a, 8101);
    descId = (await store.save(makeInsert(a, videoId, { sha: 8101 }), { promote: false })).id;
  });

  const aspectRow = (overrides: Row = {}): Row => ({
    tenant_id: a,
    video_id: videoId,
    description_id: descId,
    aspect: 'price',
    polarity: 'negative',
    intensity: 3,
    start_sec: 10,
    ...overrides,
  });
  const insertAspect = async (c: pg.PoolClient, row: Row): Promise<void> => {
    const cols = Object.keys(row);
    await c.query(
      `insert into video_aspects (${cols.join(', ')}) values (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
      cols.map((k) => row[k]),
    );
  };

  const cases: [name: string, constraint: string, overrides: Row][] = [
    ['unknown aspect', 'video_aspects_aspect_valid', { aspect: 'smell' }],
    ['unknown polarity', 'video_aspects_polarity_valid', { polarity: 'angry' }],
    ['intensity 0', 'video_aspects_intensity_range', { intensity: 0 }],
    ['intensity 6', 'video_aspects_intensity_range', { intensity: 6 }],
    ['negative start_sec', 'video_aspects_start_sec_nonneg', { start_sec: -1 }],
    ['negative complaint_count', 'video_aspects_complaint_count_nonneg', { complaint_count: -1 }],
    ['negative praise_count', 'video_aspects_praise_count_nonneg', { praise_count: -1 }],
  ];

  it.each(cases)('rejects %s', async (_name, constraint, overrides) => {
    await expect(
      ownerTx(owner, a, (c) => insertAspect(c, aspectRow(overrides))),
    ).rejects.toMatchObject({ code: '23514', constraint });
  });

  it('accepts all 13 aspects and all 4 polarities', async () => {
    await expect(
      ownerTx(owner, a, async (c) => {
        for (const aspect of ASPECTS) await insertAspect(c, aspectRow({ aspect }));
        for (const [i, polarity] of ['positive', 'negative', 'mixed', 'neutral'].entries()) {
          await c.query('delete from video_aspects where video_id = $1 and aspect = $2', [
            videoId,
            ASPECTS[i],
          ]);
          await insertAspect(c, aspectRow({ aspect: ASPECTS[i], polarity }));
        }
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
  });

  it('has primary key (video_id, aspect)', async () => {
    await expect(
      ownerTx(owner, a, async (c) => {
        await insertAspect(c, aspectRow());
        await insertAspect(c, aspectRow({ polarity: 'mixed' }));
      }),
    ).rejects.toMatchObject({ code: '23505', constraint: 'video_aspects_pkey' });
  });

  it('refuses a missing video or a missing description', async () => {
    await expect(
      ownerTx(owner, a, (c) => insertAspect(c, aspectRow({ video_id: randomUUID() }))),
    ).rejects.toMatchObject({ code: '23503', constraint: 'video_aspects_video_fk' });
    await expect(
      ownerTx(owner, a, (c) => insertAspect(c, aspectRow({ description_id: randomUUID() }))),
    ).rejects.toMatchObject({ code: '23503', constraint: 'video_aspects_description_fk' });
  });
});

// ---------------------------------------------------------------------------
// Store round trip (Postgres specifics: jsonb, aspects projection, atomicity)
// ---------------------------------------------------------------------------

describe('createPgDescriptionStore round trip', () => {
  const aspectsOf = (tenantId: string, videoId: string) =>
    withTenant(tenantId, (t) =>
      t
        .selectFrom('video_aspects')
        .selectAll()
        .where('video_id', '=', videoId)
        .orderBy('aspect')
        .execute(),
    );

  it('round-trips the jsonb description, check errors and numeric cost exactly', async () => {
    const videoId = await seedVideo(a, 9001);
    const input = makeInsert(a, videoId, { sha: 9001, kind: 'repaired' });
    const saved = await store.save(input, { promote: false });
    const read = await store.findByCacheKey(a, input.cacheKey);
    expect(read).toEqual(saved);
    expect(read?.description).toEqual(input.description);
    expect(read?.checkErrors).toEqual(input.checkErrors);
    expect(read?.costUsd).toBe(input.costUsd);
    expect(read?.createdAt).toBeInstanceOf(Date);
  });

  it('promote writes the video_aspects projection for a valid description', async () => {
    const videoId = await seedVideo(a, 9002);
    const input = makeInsert(a, videoId, { sha: 9002 });
    const rec = await store.save(input, { promote: true });
    const rows = await aspectsOf(a, videoId);
    const want = aspectRows(makeDescription());
    expect(rows.map((r) => r.aspect)).toEqual(want.map((r) => r.aspect).sort());
    const price = rows.find((r) => r.aspect === 'price');
    expect(price).toMatchObject({
      tenant_id: a,
      video_id: videoId,
      description_id: rec.id,
      polarity: 'negative',
      intensity: 4,
      start_sec: 42,
      complaint_count: 1,
      praise_count: 0,
    });
    expect(rows.find((r) => r.aspect === 'battery')).toMatchObject({
      polarity: 'positive',
      complaint_count: 0,
      praise_count: 1,
    });
  });

  it('promote(id) moves the aspect rows to the promoted row; a repeat is a no-op', async () => {
    const videoId = await seedVideo(a, 9010);
    const old = await store.save(makeInsert(a, videoId, { sha: 9010 }), { promote: true });
    const pilot = await store.save(
      makeInsert(a, videoId, { sha: 9010, promptVersion: 'describe.v3' }),
      { promote: false },
    );
    expect((await aspectsOf(a, videoId)).every((r) => r.description_id === old.id)).toBe(true);

    const rec = await store.promote(a, pilot.id);
    expect(rec).toMatchObject({ id: pilot.id, isCurrent: true });
    const rows = await aspectsOf(a, videoId);
    expect(rows.map((r) => r.aspect)).toEqual(
      aspectRows(makeDescription())
        .map((r) => r.aspect)
        .sort(),
    );
    expect(rows.every((r) => r.description_id === pilot.id)).toBe(true);

    expect(await store.promote(a, pilot.id)).toEqual(rec);
    expect((await aspectsOf(a, videoId)).map((r) => r.aspect)).toEqual(rows.map((r) => r.aspect));
    // Another tenant cannot promote it (RLS hides the row).
    await expect(store.promote(b, old.id)).rejects.toThrow(/no description/);
    expect((await store.findCurrent(a, videoId))?.id).toBe(pilot.id);
  });

  it('a later promote replaces the aspect rows; a needs_review promote leaves none', async () => {
    const videoId = await seedVideo(a, 9003);
    await store.save(makeInsert(a, videoId, { sha: 9003 }), { promote: true });
    const d2 = makeDescription({
      aspectSentiments: [
        {
          aspect: 'sound',
          polarity: 'mixed',
          intensity: 2,
          evidence: 'Decent but thin.',
          startSec: 30,
        },
      ],
      complaints: [],
      praises: [],
    });
    const second = await store.save(
      makeInsert(a, videoId, { sha: 9003, promptVersion: 'describe.v2', description: d2 }),
      { promote: true },
    );
    let rows = await aspectsOf(a, videoId);
    expect(rows.map((r) => [r.aspect, r.description_id])).toEqual([['sound', second.id]]);

    await store.save(
      makeInsert(a, videoId, { sha: 9003, promptVersion: 'describe.v3', kind: 'needs_review' }),
      {
        promote: true,
      },
    );
    rows = await aspectsOf(a, videoId);
    expect(rows).toEqual([]);
  });

  it('a --no-promote save leaves the current row and its aspect rows untouched', async () => {
    const videoId = await seedVideo(a, 9004);
    const cur = await store.save(makeInsert(a, videoId, { sha: 9004 }), { promote: true });
    const before = await aspectsOf(a, videoId);
    await store.save(makeInsert(a, videoId, { sha: 9004, model: 'gemini-3-flash-preview' }), {
      promote: false,
    });
    expect(await aspectsOf(a, videoId)).toEqual(before);
    expect((await store.findCurrent(a, videoId))?.id).toBe(cur.id);
  });

  it('promote of a description with no aspects clears the old aspect rows', async () => {
    const videoId = await seedVideo(a, 9005);
    await store.save(makeInsert(a, videoId, { sha: 9005 }), { promote: true });
    expect(await aspectsOf(a, videoId)).not.toHaveLength(0);
    const empty = makeDescription({ aspectSentiments: [], complaints: [], praises: [] });
    await store.save(
      makeInsert(a, videoId, { sha: 9005, promptVersion: 'describe.v2', description: empty }),
      {
        promote: true,
      },
    );
    expect(await aspectsOf(a, videoId)).toEqual([]);
  });

  it('concurrent promotions of one video leave exactly one current row and consistent aspects', async () => {
    const videoId = await seedVideo(a, 9006);
    const results = await Promise.all(
      ['p1', 'p2', 'p3', 'p4'].map((promptVersion) =>
        store.save(makeInsert(a, videoId, { sha: 9006, promptVersion }), { promote: true }),
      ),
    );
    const all = await store.listForVideo(a, videoId);
    expect(all).toHaveLength(results.length);
    const current = all.filter((r) => r.isCurrent);
    expect(current).toHaveLength(1);
    const rows = await aspectsOf(a, videoId);
    expect(new Set(rows.map((r) => r.description_id))).toEqual(new Set(current.map((r) => r.id)));
  });

  it('a failed promote rolls back entirely', async () => {
    const videoId = await seedVideo(a, 9007);
    const cur = await store.save(makeInsert(a, videoId, { sha: 9007 }), { promote: true });
    const before = await aspectsOf(a, videoId);
    // Duplicate cache key: the insert fails before any flip.
    await expect(
      store.save(makeInsert(a, videoId, { sha: 9007 }), { promote: true }),
    ).rejects.toThrow(/cacheKey/);
    expect((await store.findCurrent(a, videoId))?.id).toBe(cur.id);
    expect(await aspectsOf(a, videoId)).toEqual(before);
  });

  it('listCurrent covers the tenant and nothing else', async () => {
    const listed = await store.listCurrent(a);
    expect(listed.every((r) => r.tenantId === a && r.isCurrent)).toBe(true);
    expect(await withSystem(async () => store.listCurrent(randomUUID()))).toEqual([]);
  });
});
