import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  closeDatabase,
  createPgVideoStore,
  MVP_TENANT_ID,
  withSystem,
  withTenant,
} from '../../../src/db/index.js';
import type { RemoteFile, VideoInsert } from '../../../src/schemas/video.js';
import { dropTenant, ownerPool, seedTenant, userUrl } from './helpers.js';

const owner = ownerPool();
const store = createPgVideoStore();
let a = '';
let b = '';

const sha = (n: number): string => n.toString(16).padStart(64, '0');

function insertFor(tenantId: string, key: string, n: number): VideoInsert {
  return {
    tenantId,
    externalKey: key,
    sourceUrl: `https://www.youtube.com/watch?v=${key}`,
    contentSha256: sha(n),
    bytes: 1_234_567,
    durationMs: 61_500,
    width: 1280,
    height: 720,
    mimeType: 'video/mp4',
  };
}

const filesRemote = (expiresAt: Date): RemoteFile => ({
  backend: 'gemini_files',
  name: 'files/abc123',
  uri: 'https://generativelanguage.googleapis.com/v1beta/files/abc123',
  expiresAt,
});

beforeAll(async () => {
  a = await seedTenant(owner, 'va');
  b = await seedTenant(owner, 'vb');
});

afterAll(async () => {
  await dropTenant(owner, a);
  await dropTenant(owner, b);
  await owner.end();
  await closeDatabase();
});

describe('RLS on videos', () => {
  let aVideoId = '';
  let bVideoId = '';

  beforeAll(async () => {
    aVideoId = (await store.upsert(insertFor(a, 'rlsAAAAAAAA', 101))).id;
    bVideoId = (await store.upsert(insertFor(b, 'rlsBBBBBBBB', 102))).id;
  });

  it('enforces ENABLE + FORCE RLS on videos', async () => {
    const res = await owner.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      "select relrowsecurity, relforcerowsecurity from pg_class where relname = 'videos'",
    );
    expect(res.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
  });

  it('returns 0 rows when no tenant is set (raw app_user connection)', async () => {
    const pool = new pg.Pool({ connectionString: userUrl(), max: 1 });
    try {
      expect((await pool.query('select id from videos')).rowCount).toBe(0);
      await pool.query("select set_config('app.tenant_id', '', false)");
      expect((await pool.query('select id from videos')).rowCount).toBe(0);
    } finally {
      await pool.end();
    }
  });

  it('withSystem sees 0 video rows (fails safe)', async () => {
    const rows = await withSystem((trx) => trx.selectFrom('videos').selectAll().execute());
    expect(rows).toHaveLength(0);
  });

  it('tenant A sees only A, tenant B sees only B', async () => {
    const seenByA = await withTenant(a, (trx) => trx.selectFrom('videos').select('id').execute());
    const seenByB = await withTenant(b, (trx) => trx.selectFrom('videos').select('id').execute());
    expect(seenByA.map((r) => r.id)).toEqual([aVideoId]);
    expect(seenByB.map((r) => r.id)).toEqual([bVideoId]);
    expect((await store.list(a)).map((v) => v.externalKey)).toEqual(['rlsAAAAAAAA']);
    expect((await store.list(b)).map((v) => v.externalKey)).toEqual(['rlsBBBBBBBB']);
  });

  it("tenant A cannot read B's row by explicit id or by external key", async () => {
    const rows = await withTenant(a, (trx) =>
      trx.selectFrom('videos').selectAll().where('id', '=', bVideoId).execute(),
    );
    expect(rows).toHaveLength(0);
    expect(await store.findByExternalKey(a, 'rlsBBBBBBBB')).toBeNull();
  });

  it("tenant A cannot update B's row (0 rows matched; setRemote throws)", async () => {
    const res = await withTenant(a, (trx) =>
      trx
        .updateTable('videos')
        .set({ mime_type: 'video/x-hacked' })
        .where('id', '=', bVideoId)
        .execute(),
    );
    expect(res[0]?.numUpdatedRows).toBe(0n);
    await expect(
      store.setRemote(a, bVideoId, filesRemote(new Date(Date.now() + 3_600_000))),
    ).rejects.toThrow(/no video/);
    expect((await store.findByExternalKey(b, 'rlsBBBBBBBB'))?.remote).toBeNull();
  });

  it('tenant A cannot insert a row for tenant B (WITH CHECK)', async () => {
    await expect(
      withTenant(a, (trx) =>
        trx
          .insertInto('videos')
          .values({ ...rawInsert(insertFor(b, 'rlsBXXXXXXX', 103)) })
          .execute(),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it('does not leak the tenant between consecutive transactions on a pooled connection', async () => {
    await withTenant(a, (trx) => trx.selectFrom('videos').select('id').execute());
    const rows = await withSystem((trx) => trx.selectFrom('videos').select('id').execute());
    expect(rows).toHaveLength(0);
  });
});

function rawInsert(v: VideoInsert) {
  return {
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
}

describe('videos constraints and grants', () => {
  it('UNIQUE(tenant_id, content_sha256): same sha under a different key is rejected', async () => {
    await store.upsert(insertFor(a, 'shaAAAAAAAA', 201));
    await expect(store.upsert(insertFor(a, 'shaBBBBBBBB', 201))).rejects.toThrow(
      /already belongs to another video/,
    );
    await expect(
      withTenant(a, (trx) =>
        trx
          .insertInto('videos')
          .values(rawInsert(insertFor(a, 'shaCCCCCCCC', 201)))
          .execute(),
      ),
    ).rejects.toMatchObject({ code: '23505', constraint: 'videos_tenant_content_sha256_key' });
    // The failed upsert left nothing behind.
    expect(await store.findByExternalKey(a, 'shaBBBBBBBB')).toBeNull();
  });

  it('UNIQUE(tenant_id, external_key): a plain insert of the same key is rejected', async () => {
    await store.upsert(insertFor(a, 'keyAAAAAAAA', 202));
    await expect(
      withTenant(a, (trx) =>
        trx
          .insertInto('videos')
          .values(rawInsert(insertFor(a, 'keyAAAAAAAA', 203)))
          .execute(),
      ),
    ).rejects.toMatchObject({ code: '23505', constraint: 'videos_tenant_external_key_key' });
  });

  it('both uniques are per tenant: the same key and sha may exist under another tenant', async () => {
    await store.upsert(insertFor(a, 'perTenantAA', 204));
    const other = await store.upsert(insertFor(b, 'perTenantAA', 204));
    expect(other.tenantId).toBe(b);
  });

  it('app_user DELETE is denied', async () => {
    const v = await store.upsert(insertFor(a, 'delAAAAAAAA', 205));
    await expect(
      withTenant(a, (trx) => sql`delete from videos where id = ${v.id}`.execute(trx)),
    ).rejects.toThrow(/permission denied/);
    expect(await store.findByExternalKey(a, 'delAAAAAAAA')).not.toBeNull();
  });

  it('CHECKs reject malformed rows', async () => {
    const base = insertFor(a, 'chkAAAAAAAA', 206);
    const bad: [string, Record<string, unknown>][] = [
      ['external_key', { external_key: 'short' }],
      ['content_sha256', { content_sha256: 'A'.repeat(64) }],
      ['bytes', { bytes: 0 }],
      ['duration', { duration_ms: 0 }],
      ['dims paired', { height: null }],
      ['width positive', { width: 0, height: 0 }],
      ['remote uri without backend', { remote_uri: 'https://example.com/x' }],
      ['remote name without backend', { remote_name: 'files/x' }],
      ['unknown backend', { remote_backend: 'ftp', remote_uri: 'ftp://x' }],
      [
        'gemini_files without expiry',
        { remote_backend: 'gemini_files', remote_uri: 'https://x.test/f', remote_name: 'files/x' },
      ],
      [
        'youtube_url with a name',
        { remote_backend: 'youtube_url', remote_uri: 'https://x.test/f', remote_name: 'files/x' },
      ],
    ];
    for (const [label, patch] of bad) {
      await expect(
        withTenant(a, (trx) =>
          trx
            .insertInto('videos')
            .values({ ...rawInsert(base), ...patch })
            .execute(),
        ),
        label,
      ).rejects.toMatchObject({ code: '23514' });
    }
  });
});

describe('createPgVideoStore', () => {
  it('round-trips an insert and reads it back through find and list', async () => {
    const input = insertFor(a, 'rtAAAAAAAAA', 301);
    const saved = await store.upsert(input);
    expect(saved).toMatchObject({ ...input, remote: null });
    expect(saved.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(typeof saved.bytes).toBe('number');
    expect(saved.createdAt).toBeInstanceOf(Date);
    expect(await store.findByExternalKey(a, 'rtAAAAAAAAA')).toEqual(saved);
    expect((await store.list(a)).find((v) => v.id === saved.id)).toEqual(saved);
    expect(await store.findByExternalKey(a, 'rtMissingXX')).toBeNull();
  });

  it('stores nullable dimensions', async () => {
    const saved = await store.upsert({
      ...insertFor(a, 'rtNoDimsAAA', 302),
      width: null,
      height: null,
    });
    expect(saved.width).toBeNull();
    expect(saved.height).toBeNull();
  });

  it('upsert on the same key and sha keeps the id, createdAt and remote, and bumps updatedAt', async () => {
    const first = await store.upsert(insertFor(a, 'upKeepAAAAA', 303));
    const expiresAt = new Date(Date.now() + 48 * 3_600_000);
    await store.setRemote(a, first.id, filesRemote(expiresAt));
    const second = await store.upsert({
      ...insertFor(a, 'upKeepAAAAA', 303),
      durationMs: 70_000,
      bytes: 999,
    });
    expect(second.id).toBe(first.id);
    expect(second.createdAt).toEqual(first.createdAt);
    expect(second.durationMs).toBe(70_000);
    expect(second.bytes).toBe(999);
    expect(second.remote).toEqual(filesRemote(new Date(expiresAt.getTime())));
    expect(second.updatedAt.getTime()).toBeGreaterThan(first.updatedAt.getTime());
  });

  it('upsert with a changed sha clears remote and overwrites the row', async () => {
    const first = await store.upsert(insertFor(a, 'upClearAAAA', 304));
    await store.setRemote(a, first.id, filesRemote(new Date(Date.now() + 3_600_000)));
    expect((await store.findByExternalKey(a, 'upClearAAAA'))?.remote).not.toBeNull();

    const second = await store.upsert({ ...insertFor(a, 'upClearAAAA', 305), bytes: 42 });
    expect(second.id).toBe(first.id);
    expect(second.contentSha256).toBe(sha(305));
    expect(second.bytes).toBe(42);
    expect(second.remote).toBeNull();
    expect((await store.findByExternalKey(a, 'upClearAAAA'))?.remote).toBeNull();
  });

  it('setRemote writes all four columns, including the youtube_url fallback, and bumps updatedAt', async () => {
    const v = await store.upsert(insertFor(a, 'srAAAAAAAAA', 306));
    const expiresAt = new Date('2030-01-02T03:04:05.000Z');
    await store.setRemote(a, v.id, filesRemote(expiresAt));
    const withFiles = await store.findByExternalKey(a, 'srAAAAAAAAA');
    expect(withFiles?.remote).toEqual(filesRemote(expiresAt));
    expect(withFiles?.updatedAt.getTime()).toBeGreaterThan(v.updatedAt.getTime());

    const yt: RemoteFile = {
      backend: 'youtube_url',
      name: null,
      uri: v.sourceUrl,
      expiresAt: null,
    };
    await store.setRemote(a, v.id, yt);
    expect((await store.findByExternalKey(a, 'srAAAAAAAAA'))?.remote).toEqual(yt);
  });

  it('setRemote throws when no row matches, and validates its input', async () => {
    await expect(
      store.setRemote(
        a,
        '3f2b1c4d-8e5a-4b7c-9d0e-1a2b3c4d5e6f',
        filesRemote(new Date(Date.now() + 1000)),
      ),
    ).rejects.toThrow(/no video/);
    const v = await store.upsert(insertFor(a, 'srBadAAAAAA', 307));
    await expect(
      store.setRemote(a, v.id, {
        backend: 'gemini_files',
        name: null,
        uri: 'https://x.test/f',
        expiresAt: null,
      }),
    ).rejects.toThrow();
    await expect(store.setRemote(a, 'not-a-uuid', filesRemote(new Date()))).rejects.toThrow();
  });

  it('upsert validates its input before touching the database', async () => {
    await expect(
      store.upsert({ ...insertFor(a, 'valAAAAAAAA', 308), contentSha256: 'XYZ' }),
    ).rejects.toThrow();
    await expect(
      store.upsert({ ...insertFor(a, 'valBBBBBBBB', 309), width: 100, height: null }),
    ).rejects.toThrow();
  });

  it('list is ordered by external_key in byte order', async () => {
    const keys = ['ordaaaaaaaa', 'ordZaaaaaaa', 'ord_aaaaaaa', 'ord0aaaaaaa', 'ord-aaaaaaa'];
    let n = 400;
    for (const key of keys) await store.upsert(insertFor(b, key, n++));
    const listed = (await store.list(b))
      .map((v) => v.externalKey)
      .filter((k) => k.startsWith('ord'));
    expect(listed).toEqual([...keys].sort());
  });

  it('the seeded mvp tenant id is accepted by withTenant', async () => {
    // Fails with a ZodError if MVP_TENANT_ID is not an RFC 9562 UUID. No rows are written.
    await expect(store.list(MVP_TENANT_ID)).resolves.toBeInstanceOf(Array);
  });
});
