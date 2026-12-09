import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  GOLD_INDEX_FILE,
  GOLD_VIDEO_KEYS,
  GoldIndexEntry,
  parseGoldIndex,
  parseGoldPrompt,
  serializeDescription,
  serializeGoldIndex,
  validateGoldDir,
  validateGoldText,
} from '../../../src/eval/gold.js';
import { makeDescription, makeGoldDir } from './helpers.js';

const KEYS = GOLD_VIDEO_KEYS.slice(0, 2);
const [K1, K2] = KEYS as unknown as [string, string];

const entry = (videoKey: string, verified: boolean): GoldIndexEntry => ({
  videoKey,
  prelabelModel: 'gemini-4-carbon',
  prelabelPromptVersion: 'gold.v1',
  humanVerified: verified,
  verifiedAt: verified ? '2026-12-10T09:00:00Z' : null,
});

describe('parseGoldPrompt', () => {
  it('reads the version and strips the front matter', () => {
    expect(parseGoldPrompt('---\nversion: gold.v9\n---\nDo the thing.\n')).toEqual({
      version: 'gold.v9',
      body: 'Do the thing.',
    });
    expect(parseGoldPrompt('---\r\nversion: gold.v9\r\n---\r\nBody\r\n').version).toBe('gold.v9');
  });

  it('rejects a missing version, a missing front matter or an empty body', () => {
    expect(() => parseGoldPrompt('---\nname: x\n---\nBody')).toThrow('version');
    expect(() => parseGoldPrompt('Body only')).toThrow('front matter');
    expect(() => parseGoldPrompt('---\nversion: gold.v1\n---\n  \n')).toThrow('body');
  });

  it('parses the shipped prompts/gold.v1.md', async () => {
    const text = await readFile(join(import.meta.dirname, '../../../prompts/gold.v1.md'), 'utf8');
    const prompt = parseGoldPrompt(text);
    expect(prompt.version).toBe('gold.v1');
    expect(prompt.body).toContain('Every complaint');
  });
});

describe('gold index', () => {
  it('round-trips', () => {
    const entries = [entry(K1, true), entry(K2, false)];
    expect(parseGoldIndex(serializeGoldIndex(entries))).toEqual(entries);
    expect(serializeGoldIndex([])).toBe('');
  });

  it('requires verifiedAt exactly when verified', () => {
    expect(GoldIndexEntry.safeParse({ ...entry(K1, true), verifiedAt: null }).success).toBe(false);
    expect(
      GoldIndexEntry.safeParse({ ...entry(K1, false), verifiedAt: '2026-12-10T09:00:00Z' }).success,
    ).toBe(false);
  });

  it('reports the line of a bad entry and rejects duplicates', () => {
    const good = JSON.stringify(entry(K1, false));
    expect(() => parseGoldIndex(`${good}\n{nope\n`)).toThrow('index.jsonl:2');
    expect(() => parseGoldIndex(`${good}\n${good}\n`)).toThrow('duplicate');
    expect(() => parseGoldIndex(`${JSON.stringify({ videoKey: K1 })}\n`)).toThrow('index.jsonl:1');
  });
});

describe('validateGoldText', () => {
  const good = makeDescription();

  it('accepts a valid file', () => {
    const r = validateGoldText(serializeDescription(good), null);
    expect(r.errors).toEqual([]);
    expect(r.description).toEqual(good);
  });

  it('rejects bad JSON and a schema failure', () => {
    expect(validateGoldText('{nope', null).errors[0]).toMatch(/^not JSON/);
    const r = validateGoldText(JSON.stringify({ ...good, summary: 'short' }), null);
    expect(r.errors[0]).toMatch(/^schema summary:/);
    expect(r.description).toBeNull();
  });

  it('runs the frozen semantic checks against its own durationSec', () => {
    // S5: a complaint about sound with no negative or mixed sound aspect.
    const s5 = makeDescription({
      complaints: [{ text: 'Tinny.', aspect: 'sound', severity: 2, startSec: 5 }],
    });
    expect(validateGoldText(serializeDescription(s5), null).errors).toEqual([
      expect.stringMatching(/^S5 complaints\[0\]\.aspect:/),
    ]);
    // S1: a timestamp after the file's own durationSec.
    const s1 = makeDescription({
      praises: [{ text: 'Nice.', aspect: 'battery', severity: 2, startSec: 121 }],
    });
    expect(validateGoldText(serializeDescription(s1), null).errors).toEqual([
      expect.stringMatching(/^S1 praises\[0\]\.startSec:/),
    ]);
  });

  it('errors when durationSec differs from the prelabel', () => {
    const edited = makeDescription({}, 130);
    const r = validateGoldText(serializeDescription(edited), serializeDescription(good));
    expect(r.errors).toEqual([expect.stringContaining('must not edit')]);
  });

  it('warns when the file is identical to the prelabel', () => {
    const r = validateGoldText(serializeDescription(good), serializeDescription(good));
    expect(r.errors).toEqual([]);
    expect(r.warnings).toEqual([expect.stringContaining('identical')]);
  });

  it('ignores an unreadable prelabel', () => {
    expect(validateGoldText(serializeDescription(good), '{nope')).toMatchObject({
      errors: [],
      warnings: [],
    });
  });
});

describe('validateGoldDir', () => {
  let dir: string;
  let cleanup: () => Promise<void>;
  beforeEach(async () => {
    ({ dir, cleanup } = await makeGoldDir());
  });
  afterEach(async () => {
    await cleanup();
  });

  const writeGold = (key: string, d = makeDescription()) =>
    writeFile(join(dir, `${key}.json`), serializeDescription(d));
  const writeIndex = (...entries: GoldIndexEntry[]) =>
    writeFile(join(dir, GOLD_INDEX_FILE), serializeGoldIndex(entries));

  it('reports every key pending in an empty directory, and is ok but not complete', async () => {
    const r = await validateGoldDir(dir, KEYS);
    expect(r.files.map((f) => f.status)).toEqual(['pending', 'pending']);
    expect(r).toMatchObject({ ok: true, complete: false });
  });

  it('is complete when every file is valid and verified', async () => {
    await writeGold(K1);
    await writeGold(K2);
    await writeIndex(entry(K1, true), entry(K2, true));
    const r = await validateGoldDir(dir, KEYS);
    expect(r.files.map((f) => f.status)).toEqual(['verified', 'verified']);
    expect(r).toMatchObject({ ok: true, complete: true });
  });

  it('treats a valid file that is not marked verified as unverified', async () => {
    await writeGold(K1);
    await writeIndex(entry(K1, false));
    const r = await validateGoldDir(dir, KEYS);
    expect(r.files[0]?.status).toBe('unverified');
    expect(r).toMatchObject({ ok: true, complete: false });
  });

  it('warns about a file with no index entry', async () => {
    await writeGold(K1);
    const r = await validateGoldDir(dir, KEYS);
    expect(r.files[0]).toMatchObject({ status: 'unverified' });
    expect(r.files[0]?.warnings[0]).toContain('no entry');
  });

  it('fails an invalid file, even one marked verified', async () => {
    await writeGold(K1, makeDescription({ products: [] }));
    await writeIndex(entry(K1, true));
    const r = await validateGoldDir(dir, KEYS);
    expect(r.files[0]?.status).toBe('invalid');
    expect(r.files[0]?.errors[0]).toMatch(/^S4 products:/);
    expect(r.ok).toBe(false);
  });

  it('fails a missing file that the index marks verified', async () => {
    await writeIndex(entry(K1, true));
    const r = await validateGoldDir(dir, KEYS);
    expect(r.files[0]).toMatchObject({ status: 'invalid' });
    expect(r.ok).toBe(false);
  });

  it('compares durationSec with the prelabel next to it', async () => {
    await writeFile(join(dir, `${K1}.prelabel.json`), serializeDescription(makeDescription()));
    await writeGold(K1, makeDescription({}, 125));
    const r = await validateGoldDir(dir, KEYS);
    expect(r.files[0]?.status).toBe('invalid');
  });

  it('reports a malformed or foreign index entry', async () => {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, GOLD_INDEX_FILE), '{nope\n');
    expect((await validateGoldDir(dir, KEYS)).ok).toBe(false);
    await writeIndex(entry('zzzzzzzzzzz', false));
    const r = await validateGoldDir(dir, KEYS);
    expect(r.ok).toBe(false);
    expect(r.errors[0]).toContain('unknown videoKey');
  });

  it('defaults to the 5 architect-picked keys', async () => {
    const r = await validateGoldDir(dir);
    expect(r.files.map((f) => f.videoKey)).toEqual([...GOLD_VIDEO_KEYS]);
  });
});
