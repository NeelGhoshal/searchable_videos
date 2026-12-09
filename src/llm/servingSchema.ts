/**
 * Derives the schema that is SENT to Gemini from a contract JSON Schema.
 *
 * Why: Gemini compiles `responseJsonSchema` into a constrained-decoding
 * automaton and rejects schemas with too many states (400 INVALID_ARGUMENT,
 * "too many states for serving"). Numeric bounds and array-length limits are
 * the usual cause. The contract schema (`videoDescriptionJsonSchema()`) stays
 * the strict source of truth: zod validates the full contract after the call,
 * so every stripped constraint still counts, through first-try validity, the
 * repair call and needs_review. This transform only loosens what Gemini is
 * asked to enforce.
 *
 * Probing tip: a 400 is free, but a successful probe call is billed. Throwaway
 * scripts and live tests that call Gemini must record to `llm_calls` too
 * (CLAUDE.md rule 3), through `createPgLedger()` from src/db; an in-memory
 * ledger hides the spend from the daily budget guard. Live tests use
 * `openLiveLedger()` in test/live/ledger.ts.
 *
 * It is pure, and keeps property names, `required`, `enum`, `type`, `items`,
 * `additionalProperties` and the nullable `anyOf: [T, {type: 'null'}]` form.
 */

type Json = Record<string, unknown>;

const isRecord = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Keyword groups, relaxed cumulatively by level. */
export const SERVING_STRIPS: readonly (readonly string[])[] = [
  ['maxItems', 'minItems'],
  ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'minLength', 'maxLength'],
  ['format', 'pattern'],
];

/** Description strings are cut to their first sentence, at most this many characters. */
export const SHORT_DESCRIPTION_CHARS = 80;
/** Highest level: descriptions are removed entirely. */
export const MAX_SERVING_LEVEL = 5;

/** The level `servingSchema()` applies. Chosen empirically against the live API (P2 T5). */
export const SERVING_LEVEL = 1;

/** The first sentence of `text`, cut to SHORT_DESCRIPTION_CHARS. */
export function shortenDescription(text: string): string {
  const first = /^.*?[.!?](?=\s|$)/s.exec(text.trim())?.[0] ?? text.trim();
  return first.length > SHORT_DESCRIPTION_CHARS
    ? `${first.slice(0, SHORT_DESCRIPTION_CHARS - 1).trimEnd()}…`
    : first;
}

function relax(node: unknown, level: number): unknown {
  if (Array.isArray(node)) return node.map((n) => relax(n, level));
  if (!isRecord(node)) return node;
  const drop = new Set(SERVING_STRIPS.slice(0, level).flat());
  const out: Json = {};
  for (const [key, value] of Object.entries(node)) {
    if (drop.has(key)) continue;
    if (key === 'description' && typeof value === 'string') {
      if (level >= 5) continue;
      out[key] = level >= 4 ? shortenDescription(value) : value;
    } else if (key === 'properties' && isRecord(value)) {
      // Property NAMES are data here, never keywords: recurse into the values only.
      out[key] = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, relax(v, level)]));
    } else if (key === 'enum' || key === 'required') {
      out[key] = structuredClone(value);
    } else {
      out[key] = relax(value, level);
    }
  }
  return out;
}

/** Relaxes by an explicit level (0 = unchanged copy). Used to find the level; see `SERVING_LEVEL`. */
export function relaxSchema(schema: Json, level: number): Json {
  if (!Number.isInteger(level) || level < 0 || level > MAX_SERVING_LEVEL) {
    throw new RangeError(`level must be an integer from 0 to ${MAX_SERVING_LEVEL}`);
  }
  return relax(schema, level) as Json;
}

/** The schema to pass as `responseJsonSchema`. Returns a fresh copy; the input is not modified. */
export function servingSchema(schema: Json): Json {
  return relaxSchema(schema, SERVING_LEVEL);
}
