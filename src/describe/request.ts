import type { GenerateRequest, LlmPart, MediaResolutionLevel } from '../llm/types.js';
import { servingSchema } from '../llm/servingSchema.js';
import type { VideoRecord } from '../schemas/video.js';
import {
  durationSecFromMs,
  videoDescriptionJsonSchema,
  type CheckError,
} from '../schemas/videoDescription.js';
import type { DescribePrompt } from './prompt.js';

/** Includes thinking tokens (ADR-005 §4). */
export const DESCRIBE_MAX_OUTPUT_TOKENS = 8192;
/** Above this length the video is sent at LOW media resolution. */
export const LOW_RESOLUTION_ABOVE_SEC = 120;
/** The expected output + thinking per video that the dry run prices (ADR-005 §2). */
export const EXPECTED_OUTPUT_TOKENS = 4000;
/** Prompt and schema tokens plus ~95 video tokens per second (ADR-005). Used for the budget reserve. */
const FIXED_INPUT_TOKENS = 3000;
const INPUT_TOKENS_PER_SEC = 100;
/** The repair prompt may quote up to this much of the failed output. */
const MAX_QUOTED_OUTPUT_CHARS = 40_000;
const MAX_LISTED_ERRORS = 30;

export const durationSecOf = (video: Pick<VideoRecord, 'durationMs'>): number =>
  durationSecFromMs(video.durationMs);

/** `low` when the video is over 120s. Otherwise unset, which is the model default. */
export function mediaResolutionFor(durationSec: number): MediaResolutionLevel | undefined {
  return durationSec > LOW_RESOLUTION_ABOVE_SEC ? 'low' : undefined;
}

/** Budget-guard reserve for one describe call. The dry run replaces it with a counted value. */
export function estimateDescribeInputTokens(durationSec: number): number {
  return FIXED_INPUT_TOKENS + INPUT_TOKENS_PER_SEC * durationSec;
}

/** The video as a Gemini part: the Files API URI, or the YouTube URL fallback. Never a local path. */
export function videoPart(
  video: Pick<VideoRecord, 'externalKey' | 'mimeType' | 'remote'>,
): LlmPart {
  const { remote } = video;
  if (remote === null) {
    throw new Error(`${video.externalKey} has no remote file; run pnpm ingest first`);
  }
  return remote.backend === 'youtube_url'
    ? { fileData: { fileUri: remote.uri } }
    : { fileData: { fileUri: remote.uri, mimeType: video.mimeType } };
}

/** The only per-video text: the length, so that the timestamps can be bounded. */
export function variableText(durationSec: number): string {
  return `Describe this video. It is ${durationSec} seconds long, so durationSec is ${durationSec} and every timestamp must be between 0 and ${durationSec}.`;
}

/**
 * Request order (docs/gates/P2.md): the system prompt, then the schema (both
 * stable across videos), then the video, then the variable text.
 */
export function buildDescribeRequest(args: {
  model: string;
  prompt: DescribePrompt;
  video: Pick<VideoRecord, 'externalKey' | 'mimeType' | 'remote'>;
  durationSec: number;
}): GenerateRequest {
  const mediaResolution = mediaResolutionFor(args.durationSec);
  return {
    model: args.model,
    systemInstruction: args.prompt.text,
    responseMimeType: 'application/json',
    // Gemini gets the relaxed schema; zod still enforces the full contract afterwards.
    responseJsonSchema: servingSchema(videoDescriptionJsonSchema()),
    thinkingLevel: 'low',
    maxOutputTokens: DESCRIBE_MAX_OUTPUT_TOKENS,
    ...(mediaResolution ? { mediaResolution } : {}),
    contents: [{ ...videoPart(args.video) }, { text: variableText(args.durationSec) }],
  };
}

/** The text appended to the identical prefix for the one repair call (ADR-005 §4). */
export function repairText(failedOutput: string, errors: readonly CheckError[]): string {
  const quoted =
    failedOutput.length > MAX_QUOTED_OUTPUT_CHARS
      ? `${failedOutput.slice(0, MAX_QUOTED_OUTPUT_CHARS)}\n[output truncated]`
      : failedOutput;
  const listed = errors.slice(0, MAX_LISTED_ERRORS).map((e) => {
    const where = e.path === '' ? 'document' : e.path;
    return `- [${e.code}] ${where}: ${e.message}`;
  });
  if (errors.length > MAX_LISTED_ERRORS) {
    listed.push(`- ... and ${errors.length - MAX_LISTED_ERRORS} more`);
  }
  return [
    'Your previous answer was rejected by validation.',
    '',
    'Previous answer:',
    quoted === '' ? '[empty]' : quoted,
    '',
    'Problems to fix:',
    ...listed,
    '',
    'Watch the video again if needed and reply with the complete corrected JSON object. Fix every problem, keep what was already correct, and output the JSON only.',
  ].join('\n');
}

export function repairContents(
  base: GenerateRequest['contents'],
  failedOutput: string,
  errors: readonly CheckError[],
): LlmPart[] {
  const parts: LlmPart[] = typeof base === 'string' ? [{ text: base }] : [...base];
  parts.push({ text: repairText(failedOutput, errors) });
  return parts;
}
