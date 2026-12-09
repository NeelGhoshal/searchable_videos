import {
  VideoDescription,
  schemaCheckErrors,
  semanticChecks,
  type CheckError,
} from '../schemas/videoDescription.js';

/** The verdict on one model output. */
export interface Evaluation {
  text: string;
  /** Parsed as JSON and valid against the zod schema (what Gemini was given). */
  schemaValid: boolean;
  /** The parsed description with the probed `durationSec`; null unless `schemaValid`. */
  description: VideoDescription | null;
  /** JSON/zod errors (code `schema`) or S1–S6 errors. Empty means the output passed everything. */
  errors: CheckError[];
  /** S1–S6 result; null when the output was not schema-valid. */
  checksPassed: boolean | null;
}

const schemaError = (message: string): CheckError[] => [{ code: 'schema', path: '', message }];

/**
 * Parses and checks one output. `durationSec` is the probed duration
 * (`durationSecFromMs`); it overwrites the model's value before the semantic
 * checks run, as C1 requires. The semantic checks come from the contract.
 */
export function evaluateOutput(text: string, durationSec: number): Evaluation {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    const message =
      text.trim() === ''
        ? 'the output is empty'
        : `the output is not valid JSON (it may have been cut off): ${detail}`;
    return {
      text,
      schemaValid: false,
      description: null,
      errors: schemaError(message.slice(0, 500)),
      checksPassed: null,
    };
  }
  const parsed = VideoDescription.safeParse(json);
  if (!parsed.success) {
    return {
      text,
      schemaValid: false,
      description: null,
      errors: schemaCheckErrors(parsed.error),
      checksPassed: null,
    };
  }
  const description: VideoDescription = { ...parsed.data, durationSec };
  const errors = semanticChecks(description, durationSec);
  return { text, schemaValid: true, description, errors, checksPassed: errors.length === 0 };
}
