import { describe, expect, it, vi } from 'vitest';
import {
  GEMINI_API_VERSION,
  collectAllPages,
  sdkOptionsFor,
  type PagerLike,
} from '../../../src/llm/client.js';
import { parseEnv } from '../../../src/config.js';
import { verifyModels } from '../../../src/llm/models.js';
import { fakeClient } from './helpers.js';

/** A pager over fixed pages, like the SDK's: `page` is current, nextPage advances. */
function fakePager<T>(pages: T[][]): PagerLike<T> & { fetches: number } {
  let i = 0;
  const pager = {
    fetches: 0,
    get page() {
      return pages[i] ?? [];
    },
    hasNextPage: () => i < pages.length - 1,
    nextPage: () => {
      i += 1;
      pager.fetches += 1;
      return Promise.resolve(pages[i] ?? []);
    },
  };
  return pager;
}

describe('collectAllPages', () => {
  it('follows every page, not just the first', async () => {
    const pager = fakePager([[1, 2, 3], [4, 5], [6]]);
    expect(await collectAllPages(pager)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(pager.fetches).toBe(2);
  });

  it('handles a single page', async () => {
    expect(await collectAllPages(fakePager([[1]]))).toEqual([1]);
  });

  it('is bounded', async () => {
    const endless: PagerLike<number> = {
      page: [1],
      hasNextPage: () => true,
      nextPage: () => Promise.resolve([1]),
    };
    await expect(collectAllPages(endless, undefined, 5)).rejects.toThrow(/5 pages/);
  });

  it('stops between pages when aborted', async () => {
    const ac = new AbortController();
    const pager = fakePager([[1], [2], [3]]);
    const next = pager.nextPage.bind(pager);
    pager.nextPage = () => {
      ac.abort(new Error('stop'));
      return next();
    };
    await expect(collectAllPages(pager, ac.signal)).rejects.toThrow('stop');
  });
});

describe('verifyModels', () => {
  it('does not report MISSING for a model absent from a partial listing but present via models.get', async () => {
    const client = fakeClient();
    client.listModels = () => Promise.resolve(['gemini-4-neon']);
    const exists = vi.fn((id: string) => Promise.resolve(id === 'gemini-3-flash-preview'));
    client.modelExists = exists;
    const { listedCount, results } = await verifyModels(client, [
      'gemini-4-neon',
      'gemini-3-flash-preview',
      'gemini-nope',
    ]);
    expect(listedCount).toBe(1);
    expect(results).toEqual([
      { id: 'gemini-4-neon', status: 'listed' },
      { id: 'gemini-3-flash-preview', status: 'found_by_get' },
      { id: 'gemini-nope', status: 'missing' },
    ]);
    expect(exists).toHaveBeenCalledTimes(2); // listed IDs are not re-checked
  });

  it('de-duplicates IDs', async () => {
    const client = fakeClient();
    const { results } = await verifyModels(client, ['gemini-4-neon', 'gemini-4-neon']);
    expect(results).toHaveLength(1);
  });
});

describe('sdkOptionsFor (root cause of the 29-model listing)', () => {
  const base = parseEnv({ GEMINI_API_KEY: 'test-key' });

  it('pins the Gemini API to v1beta: the SDK default v1 hides preview models and 404s on models.get', () => {
    const opts = sdkOptionsFor(base);
    expect(opts.backend).toBe('gemini_api');
    expect(opts.apiVersion).toBe('v1beta');
    expect(GEMINI_API_VERSION).toBe('v1beta');
    expect(opts.apiKey).toBe('test-key');
  });

  it('disables SDK-level retries so ledger attempts are truthful', () => {
    expect(sdkOptionsFor(base).httpOptions?.retryOptions?.attempts).toBe(1);
  });

  it('leaves the apiVersion to the SDK on Vertex', () => {
    const opts = sdkOptionsFor(
      parseEnv({
        GOOGLE_GENAI_USE_VERTEXAI: 'true',
        GOOGLE_CLOUD_PROJECT: 'p',
        GOOGLE_CLOUD_LOCATION: 'us-central1',
      }),
    );
    expect(opts.backend).toBe('vertex');
    expect(opts.vertexai).toBe(true);
    expect(opts.apiVersion).toBeUndefined();
  });
});
