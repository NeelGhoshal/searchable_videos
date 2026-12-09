import { describe, expect, it } from 'vitest';
import { ESLint } from 'eslint';
import tseslint from 'typescript-eslint';

// Guards CLAUDE.md §1.3 / §1.4: the import and query bans must actually fire.
// Virtual file paths can't be type-checked, so lint them untyped; the bans are syntactic.
const eslint = new ESLint({ overrideConfig: tseslint.configs.disableTypeChecked });

async function ruleIds(code: string, filePath: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath });
  return (result?.messages ?? []).map((m) => m.ruleId ?? '');
}

describe('lint bans', () => {
  it('bans @google/genai outside src/llm', async () => {
    const code = "import { GoogleGenAI } from '@google/genai';\nexport const x = GoogleGenAI;\n";
    expect(await ruleIds(code, 'src/describe/x.ts')).toContain('no-restricted-imports');
    expect(await ruleIds(code, 'src/llm/x.ts')).not.toContain('no-restricted-imports');
  });

  it('bans pool.query outside src/db', async () => {
    const code =
      'declare const pool: { query(s: string): Promise<unknown> };\nexport const r = pool.query("select 1");\n';
    expect(await ruleIds(code, 'src/retrieval/x.ts')).toContain('no-restricted-syntax');
    expect(await ruleIds(code, 'src/db/x.ts')).not.toContain('no-restricted-syntax');
  });

  it('bans .query() on any receiver, not just variables named pool/client', async () => {
    const code =
      'declare function database(): { pool: { query(s: string): Promise<unknown> } };\nexport const r = database().pool.query("select 1");\n';
    expect(await ruleIds(code, 'src/retrieval/x.ts')).toContain('no-restricted-syntax');
    const computed =
      'declare const db: { conn: { query(s: string): Promise<unknown> } };\nexport const r = db.conn.query("select 1");\n';
    expect(await ruleIds(computed, 'src/api/x.ts')).toContain('no-restricted-syntax');
  });

  it('bans importing pg outside src/db', async () => {
    const code = "import pg from 'pg';\nexport const x = pg;\n";
    expect(await ruleIds(code, 'src/api/x.ts')).toContain('no-restricted-imports');
    expect(await ruleIds(code, 'src/db/x.ts')).not.toContain('no-restricted-imports');
  });
}, 60_000);
