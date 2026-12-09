import type { LlmClient } from './types.js';

export type ModelCheck = 'listed' | 'found_by_get' | 'missing';

export interface ModelVerification {
  id: string;
  status: ModelCheck;
}

/**
 * Confirm model IDs exist. `models.list` is the primary source; any ID absent
 * from the listing is double-checked with a direct `models.get`, so a partial
 * listing can never produce a false MISSING.
 */
export async function verifyModels(
  client: LlmClient,
  ids: readonly string[],
  signal?: AbortSignal,
): Promise<{ listedCount: number; results: ModelVerification[] }> {
  const listed = new Set(await client.listModels(signal));
  const results: ModelVerification[] = [];
  for (const id of new Set(ids)) {
    if (listed.has(id)) {
      results.push({ id, status: 'listed' });
    } else {
      const exists = await client.modelExists(id, signal);
      results.push({ id, status: exists ? 'found_by_get' : 'missing' });
    }
  }
  return { listedCount: listed.size, results };
}
