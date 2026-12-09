import { z } from 'zod';

/** Treat empty strings (as left by a copied .env.example) as unset. */
const emptyToUndef = (v: unknown) => (v === '' ? undefined : v);
const optStr = () => z.preprocess(emptyToUndef, z.string().min(1).optional());
const usd = (def: number) => z.preprocess(emptyToUndef, z.coerce.number().positive().default(def));
const bool = z.preprocess(
  (v) => (v === '' || v === undefined ? false : v === 'true' || v === '1'),
  z.boolean(),
);

export const EnvSchema = z
  .object({
    NODE_ENV: z.preprocess(
      emptyToUndef,
      z.enum(['development', 'test', 'production']).default('development'),
    ),
    LOG_LEVEL: z.preprocess(
      emptyToUndef,
      z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
    ),

    GEMINI_API_KEY: optStr(),
    GOOGLE_GENAI_USE_VERTEXAI: bool,
    GOOGLE_CLOUD_PROJECT: optStr(),
    GOOGLE_CLOUD_LOCATION: optStr(),

    // Model pins: verified in P0 by the smoke call (CLAUDE.md §2).
    MODEL_DESCRIBE: z.preprocess(emptyToUndef, z.string().default('gemini-4-neon')),
    MODEL_DESCRIBE_FALLBACK: z.preprocess(
      emptyToUndef,
      z.string().default('gemini-3-flash-preview'),
    ),
    MODEL_AGENT: z.preprocess(emptyToUndef, z.string().default('gemini-4-neon')),
    MODEL_JUDGE: z.preprocess(emptyToUndef, z.string().default('gemini-4-neon')),
    MODEL_GOLD: z.preprocess(emptyToUndef, z.string().default('gemini-4-carbon')),
    MODEL_REWRITE: z.preprocess(emptyToUndef, z.string().default('gemini-3.1-flash-lite')),
    MODEL_EMBED: z.preprocess(emptyToUndef, z.string().default('gemini-embedding-001')),
    EMBED_DIMS: z.preprocess(emptyToUndef, z.coerce.number().int().positive().default(768)),

    DATABASE_URL: optStr(),
    DATABASE_URL_OWNER: optStr(),

    BUDGET_RUN_USD: usd(8),
    BUDGET_DAILY_USD: usd(20),
    QUERY_HARD_CAP_USD: usd(0.12),
  })
  .superRefine((env, ctx) => {
    if (env.GOOGLE_GENAI_USE_VERTEXAI) {
      for (const key of ['GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION'] as const) {
        if (!env[key])
          ctx.addIssue({ code: 'custom', path: [key], message: 'required for Vertex' });
      }
    }
  });

export type Env = z.infer<typeof EnvSchema>;

/** Parse an env record; throws with every problem listed (fail fast). */
export function parseEnv(source: Record<string, string | undefined>): Env {
  const result = EnvSchema.safeParse(source);
  if (!result.success) {
    const lines = result.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid environment:\n${lines.join('\n')}`);
  }
  return result.data;
}

/** Require a value that is optional in the schema but needed by a specific command. */
export function requireEnv<K extends keyof Env>(env: Env, key: K): NonNullable<Env[K]> {
  const value = env[key];
  if (value === undefined) {
    throw new Error(`Missing required env var ${key} for this command`);
  }
  return value;
}

let cached: Env | undefined;
export function config(): Env {
  cached ??= parseEnv(process.env);
  return cached;
}
