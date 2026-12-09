import { readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';

/** A describe prompt: the front-matter `version:` and the body sent as the system instruction. */
export interface DescribePrompt {
  /** For example `describe.v1`. It goes into the cache key and the ledger. */
  version: string;
  text: string;
}

export const PROMPTS_DIR = resolve(import.meta.dirname, '../../prompts');

const VERSION_RE = /^describe\.v([1-9][0-9]*)$/;
const FILE_RE = /^(describe\.v[1-9][0-9]*)\.md$/;

/**
 * Splits `---\nversion: describe.vN\n---\n<body>` into the version and the body.
 * Throws when the front matter is missing or has no valid `version:`.
 */
export function parsePrompt(source: string): DescribePrompt {
  const normalized = source.replace(/\r\n?/g, '\n');
  const match = /^---\n([\s\S]*?)\n---\n/.exec(normalized);
  if (!match) throw new Error('describe prompt has no front matter (--- ... ---)');
  const versionLine = /^version:\s*(\S+)\s*$/m.exec(match[1] ?? '');
  const version = versionLine?.[1];
  if (version === undefined || !VERSION_RE.test(version)) {
    throw new Error('describe prompt front matter needs `version: describe.vN`');
  }
  const text = normalized.slice(match[0].length).trim();
  if (text === '') throw new Error('describe prompt body is empty');
  return { version, text };
}

/**
 * Loads `prompts/describe.vN.md`. Without `version`, the highest N wins. The
 * front-matter version must equal the file name, so a copied file cannot
 * silently reuse another version's cache entries.
 */
export async function loadDescribePrompt(
  opts: { dir?: string; version?: string } = {},
): Promise<DescribePrompt> {
  const dir = opts.dir ?? PROMPTS_DIR;
  let version = opts.version;
  if (version === undefined) {
    const found = (await readdir(dir))
      .flatMap((name) => FILE_RE.exec(name)?.[1] ?? [])
      .map((v) => ({ v, n: Number(VERSION_RE.exec(v)?.[1]) }))
      .sort((a, b) => b.n - a.n);
    const latest = found[0];
    if (!latest) throw new Error(`no prompts/describe.vN.md found in ${dir}`);
    version = latest.v;
  }
  if (!VERSION_RE.test(version)) throw new Error(`invalid describe prompt version "${version}"`);
  const prompt = parsePrompt(await readFile(join(dir, `${version}.md`), 'utf8'));
  if (prompt.version !== version) {
    throw new Error(`${version}.md declares version ${prompt.version}`);
  }
  return prompt;
}
