import { describe, expect, it } from 'vitest';
import { InMemoryVideoStore } from '../../../src/ingest/memoryStore.js';
import {
  RemoteFile,
  VideoInsert,
  canonicalYoutubeUrl,
  type VideoInsert as VideoInsertT,
} from '../../../src/schemas/video.js';
import { TENANT } from './helpers.js';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const insert = (over: Partial<VideoInsertT> = {}): VideoInsertT => ({
  tenantId: TENANT,
  externalKey: 'abcdefghij1',
  sourceUrl: canonicalYoutubeUrl('abcdefghij1'),
  contentSha256: SHA_A,
  bytes: 1000,
  durationMs: 60_000,
  width: 720,
  height: 1280,
  mimeType: 'video/mp4',
  ...over,
});

describe('RemoteFile rules (C3)', () => {
  const files = {
    backend: 'gemini_files',
    name: 'files/abc-123',
    uri: 'https://generativelanguage.googleapis.com/v1beta/files/abc-123',
    expiresAt: new Date('2026-12-11T00:00:00Z'),
  } as const;
  const yt = {
    backend: 'youtube_url',
    name: null,
    uri: canonicalYoutubeUrl('abcdefghij1'),
    expiresAt: null,
  } as const;

  it('accepts a valid gemini_files and youtube_url remote', () => {
    expect(RemoteFile.safeParse(files).success).toBe(true);
    expect(RemoteFile.safeParse(yt).success).toBe(true);
  });

  it.each([
    ['gemini_files without expiresAt', { ...files, expiresAt: null }],
    ['gemini_files without a name', { ...files, name: null }],
    ['gemini_files with a malformed name', { ...files, name: 'abc-123' }],
    ['youtube_url with a name', { ...yt, name: 'files/x' }],
    ['youtube_url with expiresAt', { ...yt, expiresAt: new Date() }],
    ['an unknown backend', { ...files, backend: 'ftp' }],
    ['an unknown key', { ...files, extra: 1 }],
  ])('rejects %s', (_n, remote) => {
    expect(RemoteFile.safeParse(remote).success).toBe(false);
  });
});

describe('VideoInsert rules (C3)', () => {
  it('requires width and height to be both set or both null', () => {
    expect(VideoInsert.safeParse(insert({ width: null })).success).toBe(false);
    expect(VideoInsert.safeParse(insert({ width: null, height: null })).success).toBe(true);
  });

  it.each([
    ['uppercase sha', { contentSha256: 'A'.repeat(64) }],
    ['short sha', { contentSha256: 'a'.repeat(63) }],
    ['zero bytes', { bytes: 0 }],
    ['zero duration', { durationMs: 0 }],
    ['http source url', { sourceUrl: 'http://www.youtube.com/watch?v=abcdefghij1' }],
    ['bad key', { externalKey: 'short' }],
    ['bad mime', { mimeType: 'Video/MP4' }],
  ])('rejects %s', (_n, over) => {
    expect(VideoInsert.safeParse(insert(over)).success).toBe(false);
  });

  it('builds the canonical watch URL and rejects a bad key', () => {
    expect(canonicalYoutubeUrl('-Rvwe41n4_M')).toBe('https://www.youtube.com/watch?v=-Rvwe41n4_M');
    expect(() => canonicalYoutubeUrl('nope')).toThrow();
  });
});

describe('InMemoryVideoStore follows the C3 store semantics', () => {
  const remote: RemoteFile = {
    backend: 'gemini_files',
    name: 'files/x1',
    uri: 'https://generativelanguage.googleapis.com/v1beta/files/x1',
    expiresAt: new Date('2026-12-11T00:00:00Z'),
  };

  it('inserts, finds and lists in externalKey order', async () => {
    const store = new InMemoryVideoStore();
    await store.upsert(insert({ externalKey: 'bbbbbbbbbb2', contentSha256: SHA_B }));
    const a = await store.upsert(insert());
    expect(a.remote).toBeNull();
    expect((await store.findByExternalKey(TENANT, 'abcdefghij1'))?.id).toBe(a.id);
    expect((await store.list(TENANT)).map((r) => r.externalKey)).toEqual([
      'abcdefghij1',
      'bbbbbbbbbb2',
    ]);
    expect(await store.findByExternalKey(TENANT, 'nonexistent')).toBeNull();
  });

  it('scopes by tenant', async () => {
    const store = new InMemoryVideoStore();
    await store.upsert(insert());
    const other = '4a1c9d2e-7b3f-4c8d-8e62-1d3e8f9a0b21';
    expect(await store.list(other)).toEqual([]);
    expect(await store.findByExternalKey(other, 'abcdefghij1')).toBeNull();
  });

  it('keeps remote when the sha is unchanged and clears it when it changes', async () => {
    const store = new InMemoryVideoStore();
    const v = await store.upsert(insert());
    await store.setRemote(TENANT, v.id, remote);
    expect((await store.upsert(insert({ bytes: 2000 }))).remote).toEqual(remote);
    const changed = await store.upsert(insert({ contentSha256: SHA_B }));
    expect(changed.id).toBe(v.id);
    expect(changed.remote).toBeNull();
  });

  it('throws on a sha collision with another key', async () => {
    const store = new InMemoryVideoStore();
    await store.upsert(insert());
    await expect(store.upsert(insert({ externalKey: 'bbbbbbbbbb2' }))).rejects.toThrow(
      /already belongs/,
    );
  });

  it('setRemote validates and throws when no row matches', async () => {
    const store = new InMemoryVideoStore();
    const v = await store.upsert(insert());
    await expect(store.setRemote(TENANT, 'no-such-id', remote)).rejects.toThrow();
    await expect(store.setRemote(TENANT, v.id, { ...remote, expiresAt: null })).rejects.toThrow();
  });

  it('bumps updatedAt on every update', async () => {
    let t = 1_000_000;
    const store = new InMemoryVideoStore(() => new Date(t));
    const v = await store.upsert(insert());
    t += 5000;
    await store.setRemote(TENANT, v.id, remote);
    expect((await store.findByExternalKey(TENANT, v.externalKey))?.updatedAt.getTime()).toBe(
      1_005_000,
    );
  });
});
