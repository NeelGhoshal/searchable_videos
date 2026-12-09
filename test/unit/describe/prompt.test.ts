import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadDescribePrompt, parsePrompt } from '../../../src/describe/prompt.js';

let dir = '';
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sv-prompts-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('parsePrompt', () => {
  it('reads the front-matter version and the body, with CRLF tolerated', () => {
    expect(parsePrompt('---\r\nversion: describe.v3\r\n---\r\n\r\nHello.\r\n')).toEqual({
      version: 'describe.v3',
      text: 'Hello.',
    });
  });

  it('rejects a missing front matter, a bad version and an empty body', () => {
    expect(() => parsePrompt('Hello.')).toThrow(/front matter/);
    expect(() => parsePrompt('---\nname: x\n---\nHello.')).toThrow(/version/);
    expect(() => parsePrompt('---\nversion: gold.v1\n---\nHello.')).toThrow(/version/);
    expect(() => parsePrompt('---\nversion: describe.v1\n---\n  \n')).toThrow(/empty/);
  });
});

describe('loadDescribePrompt', () => {
  it('picks the highest version, numerically', async () => {
    for (const v of ['describe.v1', 'describe.v2', 'describe.v10']) {
      await writeFile(join(dir, `${v}.md`), `---\nversion: ${v}\n---\nBody ${v}.`);
    }
    await writeFile(join(dir, 'gold.v9.md'), '---\nversion: gold.v9\n---\nNot ours.');
    expect((await loadDescribePrompt({ dir })).version).toBe('describe.v10');
    expect((await loadDescribePrompt({ dir, version: 'describe.v2' })).text).toBe(
      'Body describe.v2.',
    );
  });

  it('rejects a file whose front matter disagrees with its name', async () => {
    await writeFile(join(dir, 'describe.v2.md'), '---\nversion: describe.v1\n---\nCopied.');
    await expect(loadDescribePrompt({ dir })).rejects.toThrow(/declares version/);
  });

  it('fails when there is no prompt', async () => {
    await expect(loadDescribePrompt({ dir })).rejects.toThrow(/no prompts/);
  });
});

describe('prompts/describe.v1.md', () => {
  it('loads, carries the version, and repeats the summary range (Gemini strips minLength/maxLength)', async () => {
    const p = await loadDescribePrompt({ version: 'describe.v1' });
    expect(p.version).toBe('describe.v1');
    expect(p.text).toMatch(/300 and 1500 characters/);
    expect(p.text).toContain('isPrimary');
    expect(p.text).toContain('not_a_review');
  });
});
