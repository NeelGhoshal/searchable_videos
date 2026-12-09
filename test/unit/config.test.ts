import { describe, expect, it } from 'vitest';
import { parseEnv, requireEnv } from '../../src/config.js';

describe('parseEnv', () => {
  it('applies defaults to an empty env', () => {
    const env = parseEnv({});
    expect(env.BUDGET_RUN_USD).toBe(8);
    expect(env.BUDGET_DAILY_USD).toBe(20);
    expect(env.QUERY_HARD_CAP_USD).toBe(0.12);
    expect(env.EMBED_DIMS).toBe(768);
    expect(env.GOOGLE_GENAI_USE_VERTEXAI).toBe(false);
    expect(env.MODEL_EMBED).toBe('gemini-embedding-001');
    expect(env.MODEL_GOLD).toBe('gemini-4-carbon');
  });

  it('treats empty strings from a copied .env.example as unset', () => {
    const env = parseEnv({ BUDGET_RUN_USD: '', GEMINI_API_KEY: '', LOG_LEVEL: '' });
    expect(env.BUDGET_RUN_USD).toBe(8);
    expect(env.GEMINI_API_KEY).toBeUndefined();
    expect(env.LOG_LEVEL).toBe('info');
  });

  it('coerces numeric budgets', () => {
    expect(parseEnv({ BUDGET_DAILY_USD: '1.5' }).BUDGET_DAILY_USD).toBe(1.5);
  });

  it('fails fast on invalid values, listing every issue', () => {
    expect(() => parseEnv({ BUDGET_RUN_USD: '-1', LOG_LEVEL: 'loud' })).toThrow(
      /BUDGET_RUN_USD[\s\S]*LOG_LEVEL|LOG_LEVEL[\s\S]*BUDGET_RUN_USD/,
    );
  });

  it('requires project and location in Vertex mode', () => {
    expect(() => parseEnv({ GOOGLE_GENAI_USE_VERTEXAI: 'true' })).toThrow(
      /GOOGLE_CLOUD_PROJECT/,
    );
    const env = parseEnv({
      GOOGLE_GENAI_USE_VERTEXAI: 'true',
      GOOGLE_CLOUD_PROJECT: 'p',
      GOOGLE_CLOUD_LOCATION: 'us-central1',
    });
    expect(env.GOOGLE_GENAI_USE_VERTEXAI).toBe(true);
  });

  it('requireEnv throws for missing optional keys', () => {
    const env = parseEnv({});
    expect(() => requireEnv(env, 'DATABASE_URL')).toThrow(/DATABASE_URL/);
    expect(requireEnv(parseEnv({ DATABASE_URL: 'postgres://x' }), 'DATABASE_URL')).toBe(
      'postgres://x',
    );
  });
});
