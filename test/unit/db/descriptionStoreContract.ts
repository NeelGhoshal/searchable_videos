import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  DescriptionRecord,
  type DescriptionInsert,
  type DescriptionStore,
} from '../../../src/schemas/description.js';
import { makeInsert, type InsertOptions } from './descriptionFixtures.js';

/**
 * The C3 DescriptionStore contract (docs/gates/P2.md). Backend-agnostic, so
 * the Postgres store (test/int/db) and the in-memory store (src/describe) run
 * the same assertions. A non-`.test.ts` helper, so vitest does not collect it.
 */
export interface ContractHarness {
  /** A fresh store. */
  makeStore(): DescriptionStore;
  /** Create a video for the tenant and return its id. */
  seedVideo(tenantId: string, sha: number): Promise<string>;
  /** Two tenants that exist and are isolated from each other. */
  tenants(): { a: string; b: string };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function describeDescriptionStoreContract(name: string, h: ContractHarness): void {
  describe(`DescriptionStore contract: ${name}`, () => {
    const store = h.makeStore();
    let n = 1000;
    /** A video in tenant `t`, with a unique sha so rows never collide across tests. */
    const video = async (t: string): Promise<{ videoId: string; sha: number }> => {
      const sha = ++n;
      return { videoId: await h.seedVideo(t, sha), sha };
    };
    const insertFor = (
      t: string,
      v: { videoId: string; sha: number },
      o: InsertOptions = {},
    ): DescriptionInsert => makeInsert(t, v.videoId, { sha: v.sha, ...o });

    it('save without promote returns a parseable, non-current record', async () => {
      const { a } = h.tenants();
      const v = await video(a);
      const rec = await store.save(insertFor(a, v), { promote: false });
      expect(DescriptionRecord.safeParse(rec).success).toBe(true);
      expect(rec).toMatchObject({
        tenantId: a,
        videoId: v.videoId,
        status: 'ok',
        valid: true,
        isCurrent: false,
        brand: 'Acme',
        category: 'earbuds',
        contentType: 'review',
        recommendation: 'buy_with_caveats',
        sponsored: false,
        costUsd: 0.0123,
        latencyMs: 4200,
      });
      expect(await store.findCurrent(a, v.videoId)).toBeNull();
      expect(await store.findByCacheKey(a, rec.cacheKey)).toEqual(rec);
    });

    it('findByCacheKey is null on a miss and for another tenant', async () => {
      const { a, b } = h.tenants();
      const v = await video(a);
      const rec = await store.save(insertFor(a, v), { promote: false });
      expect(await store.findByCacheKey(a, 'f'.repeat(64))).toBeNull();
      expect(await store.findByCacheKey(b, rec.cacheKey)).toBeNull();
    });

    it('a needs_review row is a cache hit, stores rawOutput and is not valid', async () => {
      const { a } = h.tenants();
      const v = await video(a);
      const rec = await store.save(insertFor(a, v, { kind: 'needs_review' }), { promote: false });
      expect(rec).toMatchObject({
        status: 'needs_review',
        valid: false,
        description: null,
        rawOutput: '{"title": "truncated',
        brand: null,
        category: null,
        contentType: null,
        recommendation: null,
        sponsored: null,
        firstSchemaValid: false,
        firstChecksPassed: null,
      });
      expect((await store.findByCacheKey(a, rec.cacheKey))?.id).toBe(rec.id);
    });

    it('stores a repaired row with its check errors', async () => {
      const { a } = h.tenants();
      const v = await video(a);
      const rec = await store.save(insertFor(a, v, { kind: 'repaired' }), { promote: false });
      expect(rec.status).toBe('repaired');
      expect(rec.checkErrors).toEqual([expect.objectContaining({ code: 'S5' })]);
      expect(rec.repairAttempted).toBe(true);
    });

    it('throws on a duplicate (tenant, cacheKey), including when promoting', async () => {
      const { a } = h.tenants();
      const v = await video(a);
      await store.save(insertFor(a, v), { promote: false });
      await expect(store.save(insertFor(a, v), { promote: false })).rejects.toThrow(/cacheKey/);
      await expect(store.save(insertFor(a, v), { promote: true })).rejects.toThrow(/cacheKey/);
      // The failed promote changed nothing.
      expect(await store.findCurrent(a, v.videoId)).toBeNull();
      expect(await store.listForVideo(a, v.videoId)).toHaveLength(1);
    });

    it('throws when the video does not exist, or belongs to another tenant', async () => {
      const { a, b } = h.tenants();
      const missing = { videoId: randomUUID(), sha: 424242 };
      await expect(store.save(insertFor(a, missing), { promote: false })).rejects.toThrow(
        /no video/,
      );
      const v = await video(b);
      await expect(store.save(insertFor(a, v), { promote: true })).rejects.toThrow(/no video/);
    });

    it('rejects an invalid DescriptionInsert', async () => {
      const { a } = h.tenants();
      const v = await video(a);
      const bad = { ...insertFor(a, v), status: 'repaired' } as DescriptionInsert;
      await expect(store.save(bad, { promote: false })).rejects.toThrow();
    });

    it('promote makes the row current and findCurrent returns it', async () => {
      const { a } = h.tenants();
      const v = await video(a);
      const rec = await store.save(insertFor(a, v), { promote: true });
      expect(rec.isCurrent).toBe(true);
      expect((await store.findCurrent(a, v.videoId))?.id).toBe(rec.id);
      expect((await store.findByCacheKey(a, rec.cacheKey))?.isCurrent).toBe(true);
    });

    it('promoting a second row unsets the first, and a --no-promote save leaves current alone', async () => {
      const { a } = h.tenants();
      const v = await video(a);
      const first = await store.save(insertFor(a, v, { promptVersion: 'describe.v1' }), {
        promote: true,
      });
      await sleep(5);
      const second = await store.save(insertFor(a, v, { promptVersion: 'describe.v2' }), {
        promote: true,
      });
      expect((await store.findCurrent(a, v.videoId))?.id).toBe(second.id);
      await sleep(5);
      const third = await store.save(insertFor(a, v, { model: 'gemini-3-flash-preview' }), {
        promote: false,
      });
      expect((await store.findCurrent(a, v.videoId))?.id).toBe(second.id);
      expect(third.isCurrent).toBe(false);

      const all = await store.listForVideo(a, v.videoId);
      expect(all.map((r) => r.id)).toEqual([third.id, second.id, first.id]);
      expect(all.filter((r) => r.isCurrent).map((r) => r.id)).toEqual([second.id]);
    });

    it('an invalid (needs_review) row can be promoted and becomes current', async () => {
      const { a } = h.tenants();
      const v = await video(a);
      await store.save(insertFor(a, v), { promote: true });
      await sleep(5);
      const bad = await store.save(insertFor(a, v, { kind: 'needs_review', promptVersion: 'p2' }), {
        promote: true,
      });
      const cur = await store.findCurrent(a, v.videoId);
      expect(cur?.id).toBe(bad.id);
      expect(cur?.valid).toBe(false);
    });

    it('promote(id) makes a --no-promote row current and unsets the old one', async () => {
      const { a } = h.tenants();
      const v = await video(a);
      const old = await store.save(insertFor(a, v, { promptVersion: 'describe.v2' }), {
        promote: true,
      });
      const pilot = await store.save(insertFor(a, v, { promptVersion: 'describe.v3' }), {
        promote: false,
      });
      const rec = await store.promote(a, pilot.id);
      expect(DescriptionRecord.safeParse(rec).success).toBe(true);
      expect(rec).toMatchObject({ id: pilot.id, isCurrent: true });
      expect((await store.findCurrent(a, v.videoId))?.id).toBe(pilot.id);
      const all = await store.listForVideo(a, v.videoId);
      expect(all.find((r) => r.id === old.id)?.isCurrent).toBe(false);
      expect(all.filter((r) => r.isCurrent)).toHaveLength(1);
    });

    it('promote(id) on the current row is a no-op that returns it', async () => {
      const { a } = h.tenants();
      const v = await video(a);
      const cur = await store.save(insertFor(a, v), { promote: true });
      expect(await store.promote(a, cur.id)).toEqual(cur);
      expect((await store.findCurrent(a, v.videoId))?.id).toBe(cur.id);
    });

    it('promote(id) throws for an unknown id and for another tenant’s row', async () => {
      const { a, b } = h.tenants();
      const v = await video(a);
      const rec = await store.save(insertFor(a, v), { promote: false });
      await expect(store.promote(a, randomUUID())).rejects.toThrow(/no description/);
      await expect(store.promote(b, rec.id)).rejects.toThrow(/no description/);
      expect(await store.findCurrent(a, v.videoId)).toBeNull();
    });

    it('listForVideo is empty for an unknown video and scoped to the tenant', async () => {
      const { a, b } = h.tenants();
      const v = await video(a);
      await store.save(insertFor(a, v), { promote: false });
      expect(await store.listForVideo(a, randomUUID())).toEqual([]);
      expect(await store.listForVideo(b, v.videoId)).toEqual([]);
    });

    it('listCurrent returns only current rows of the tenant, ordered by videoId', async () => {
      const { a, b } = h.tenants();
      const vs = [await video(a), await video(a), await video(a)];
      const currentIds = new Set<string>();
      for (const [i, v] of vs.entries()) {
        const rec = await store.save(insertFor(a, v), { promote: i !== 2 });
        if (i !== 2) currentIds.add(rec.id);
      }
      const other = await video(b);
      await store.save(insertFor(b, other), { promote: true });

      const listed = await store.listCurrent(a);
      const ours = listed.filter((r) => vs.some((v) => v.videoId === r.videoId));
      expect(ours.map((r) => r.id).sort()).toEqual([...currentIds].sort());
      expect(listed.every((r) => r.tenantId === a && r.isCurrent)).toBe(true);
      const ids = listed.map((r) => r.videoId);
      expect(ids).toEqual([...ids].sort());
      expect(listed.some((r) => r.videoId === other.videoId)).toBe(false);
    });

    it('the same cacheKey may exist in two tenants', async () => {
      const { a, b } = h.tenants();
      const va = await video(a);
      const vb = { videoId: await h.seedVideo(b, va.sha), sha: va.sha };
      const ra = await store.save(insertFor(a, va), { promote: false });
      const rb = await store.save(insertFor(b, vb), { promote: false });
      expect(ra.cacheKey).toBe(rb.cacheKey);
      expect(ra.id).not.toBe(rb.id);
    });
  });
}
