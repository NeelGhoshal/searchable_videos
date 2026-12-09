import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { InMemoryDescriptionStore } from '../../../src/describe/memoryStore.js';
import { InMemoryVideoStore } from '../../../src/ingest/memoryStore.js';
import { hex64, makeDescription, makeInsert } from '../db/descriptionFixtures.js';
import { describeDescriptionStoreContract } from '../db/descriptionStoreContract.js';

const A = randomUUID();
const B = randomUUID();

/** One video store shared by every store the harness makes, as the real DB is shared. */
function harness() {
  const videos = new InMemoryVideoStore();
  return {
    videos,
    makeStore: () => new InMemoryDescriptionStore({ videos }),
    seedVideo: async (tenantId: string, sha: number): Promise<string> => {
      const key = `d${sha.toString().padStart(10, '0')}`;
      const v = await videos.upsert({
        tenantId,
        externalKey: key,
        sourceUrl: `https://www.youtube.com/watch?v=${key}`,
        contentSha256: hex64(sha),
        bytes: 1000,
        durationMs: 60_000,
        width: 1280,
        height: 720,
        mimeType: 'video/mp4',
      });
      return v.id;
    },
    tenants: () => ({ a: A, b: B }),
  };
}

const h = harness();
describeDescriptionStoreContract('InMemoryDescriptionStore', h);

describe('InMemoryDescriptionStore: video_aspects (C2)', () => {
  it('promote replaces the video aspects from aspectRows, and only for a valid row', async () => {
    const hh = harness();
    const store = hh.makeStore();
    const videoId = await hh.seedVideo(A, 7);

    const first = await store.save(makeInsert(A, videoId, { sha: 7 }), { promote: true });
    expect(store.aspectsOf(videoId).map((r) => [r.aspect, r.polarity, r.complaintCount])).toEqual([
      ['price', 'negative', 1],
      ['battery', 'positive', 0],
    ]);
    expect(store.aspectsOf(videoId).every((r) => r.descriptionId === first.id)).toBe(true);

    // Without promote the aspects do not change.
    await store.save(makeInsert(A, videoId, { sha: 7, model: 'gemini-3-flash-preview' }), {
      promote: false,
    });
    expect(store.aspectsOf(videoId)).toHaveLength(2);

    // An invalid current row leaves the video with no aspect rows.
    await store.save(
      makeInsert(A, videoId, { sha: 7, kind: 'needs_review', promptVersion: 'p2' }),
      {
        promote: true,
      },
    );
    expect(store.aspectsOf(videoId)).toEqual([]);
  });

  it('denormalized columns come from the description', async () => {
    const hh = harness();
    const store = hh.makeStore();
    const videoId = await hh.seedVideo(A, 8);
    const rec = await store.save(makeInsert(A, videoId, { sha: 8 }), { promote: false });
    expect(rec.description).toEqual(makeDescription());
    expect(rec).toMatchObject({ brand: 'Acme', category: 'earbuds' });
  });
});
