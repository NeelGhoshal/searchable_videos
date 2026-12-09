// @ts-check
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';
import globals from 'globals';

/** Rules shared by every file outside the owning module. */
const genaiBan = {
  name: '@google/genai',
  message: 'All LLM calls go through src/llm (CLAUDE.md §1.3).',
};
const pgBan = {
  name: 'pg',
  message: 'All DB access goes through withTenant() in src/db (CLAUDE.md §1.4).',
};
const poolQueryBan = {
  // Any `<expr>.query(...)`, including `database().pool.query()` or `x.client.query()`.
  selector: "CallExpression[callee.type='MemberExpression'][callee.property.name='query']",
  message: '.query() is only allowed in src/db; use withTenant()/withSystem() (CLAUDE.md §1.4).',
};

export default tseslint.config(
  { ignores: ['node_modules', 'dist', 'coverage', 'web', 'data', 'db/migrations'] },
  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  {
    languageOptions: {
      globals: globals.node,
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
      'no-restricted-imports': ['error', { paths: [genaiBan, pgBan] }],
      'no-restricted-syntax': ['error', poolQueryBan],
    },
  },
  {
    files: ['src/llm/**'],
    rules: { 'no-restricted-imports': ['error', { paths: [pgBan] }] },
  },
  {
    files: ['src/db/**'],
    rules: {
      'no-restricted-imports': ['error', { paths: [genaiBan] }],
      'no-restricted-syntax': 'off',
    },
  },
  {
    // Integration tests may open raw connections to assert RLS behaviour.
    files: ['test/int/**'],
    rules: {
      'no-restricted-imports': ['error', { paths: [genaiBan] }],
      'no-restricted-syntax': 'off',
    },
  },
  { files: ['**/*.js'], ...tseslint.configs.disableTypeChecked },
  prettier,
);
