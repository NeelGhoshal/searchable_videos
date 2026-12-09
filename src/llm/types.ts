/**
 * SDK-agnostic request/response types for src/llm. Only `client.ts` knows the
 * `@google/genai` shapes; everything else (and every test) uses these.
 */
import type { LlmBackend } from '../schemas/llmCall.js';

export type LlmPart =
  | { text: string }
  | { fileData: { fileUri: string; mimeType?: string } }
  | { inlineData: { data: string; mimeType: string } };

export type LlmContents = string | LlmPart[];

export type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high';
export type MediaResolutionLevel = 'low' | 'medium' | 'high';

export interface GenerateRequest {
  /** Requested model ID. */
  model: string;
  contents: LlmContents;
  systemInstruction?: string;
  temperature?: number;
  maxOutputTokens?: number;
  responseMimeType?: string;
  /** JSON Schema from `z.toJSONSchema()`. */
  responseJsonSchema?: unknown;
  thinkingLevel?: ThinkingLevel;
  mediaResolution?: MediaResolutionLevel;
}

export interface LlmUsage {
  inputTokens: number;
  /** Subset of inputTokens; audio is priced separately. */
  inputAudioTokens: number;
  outputTokens: number;
  /** Billed as output. */
  thinkingTokens: number;
  cachedTokens: number;
}

export const ZERO_USAGE: LlmUsage = Object.freeze({
  inputTokens: 0,
  inputAudioTokens: 0,
  outputTokens: 0,
  thinkingTokens: 0,
  cachedTokens: 0,
});

/** One HTTP round trip, as seen by the client adapter. */
export interface RawGenerateResult {
  text: string;
  modelVersion: string | null;
  finishReason: string | null;
  usage: LlmUsage;
}

/** The narrow surface of Gemini that the rest of the codebase may use. */
export interface LlmClient {
  readonly backend: LlmBackend;
  /** One HTTP request. Retries live in `generate()`, never in the SDK. */
  generateContent(req: GenerateRequest, signal?: AbortSignal): Promise<RawGenerateResult>;
  countTokens(model: string, contents: LlmContents, signal?: AbortSignal): Promise<number>;
  /** Model IDs without the `models/` prefix. */
  listModels(signal?: AbortSignal): Promise<string[]>;
  /** Direct lookup (models.get); false only on 404. Cross-check for listModels. */
  modelExists(model: string, signal?: AbortSignal): Promise<boolean>;
}
