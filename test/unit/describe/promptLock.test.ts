import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PROMPTS_DIR, loadDescribePrompt } from '../../../src/describe/prompt.js';

/**
 * Prompt lock (P2 D3). A released describe prompt is part of the cache key
 * (`promptVersion`), so editing one in place would leave stale descriptions
 * under an unchanged version. Any change goes into a new file, `describe.vN+1`,
 * and its hash is added here. These are sha256 of the LF-normalized file.
 */
const LOCKED: Record<string, string> = {
  'describe.v1': '7354a46ab6a1323ce19865bd0d66f460e09b6fbc1ff837b60bc5533e7ba2b73f',
  'describe.v2': '6972735f1b1509cb156c47c18187bd7a5f3750bf7dd73c00631922d44c8efee7',
  'describe.v3': 'c5919763aa3b05410711d7f617692121a4e92a62ae8ceb9760a4773ab1eea4f3',
};

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

describe('describe prompt lock', () => {
  for (const [version, expected] of Object.entries(LOCKED)) {
    it(`${version}.md is unchanged`, async () => {
      const raw = await readFile(join(PROMPTS_DIR, `${version}.md`), 'utf8');
      expect(
        sha256(raw.replace(/\r\n?/g, '\n')),
        `${version}.md was edited. Released prompts are immutable: put the change in a new describe.vN file.`,
      ).toBe(expected);
    });
  }

  it('the default prompt is the highest version, and every released version is locked', async () => {
    const prompt = await loadDescribePrompt();
    expect(Number(prompt.version.replace('describe.v', ''))).toBeGreaterThanOrEqual(3);
    expect(Object.keys(LOCKED)).toContain(prompt.version);
  });
});
