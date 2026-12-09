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

export type RemoteFileState = 'PROCESSING' | 'ACTIVE' | 'FAILED';

/** A Files API resource, as seen by the rest of the codebase. */
export interface LlmFile {
  /** `files/<id>` */
  name: string;
  uri: string;
  mimeType: string | null;
  state: RemoteFileState;
  /** Files API `expirationTime`; null when the service did not report one. */
  expiresAt: Date | null;
  sizeBytes: number | null;
  /** Service-reported processing error, when `state` is FAILED. */
  errorMessage: string | null;
}

export interface UploadFileRequest {
  /** Absolute path on local disk. */
  path: string;
  mimeType: string;
  displayName?: string;
}

/**
 * The Files API surface. Separate from `LlmClient` because it is free, only
 * exists on the Gemini Developer API (not Vertex) and is never budget-guarded.
 */
export interface FilesClient {
  readonly backend: LlmBackend;
  /** One HTTP upload. Retries and polling live in `uploadAndWaitActive()`. */
  upload(req: UploadFileRequest, signal?: AbortSignal): Promise<LlmFile>;
  get(name: string, signal?: AbortSignal): Promise<LlmFile>;
}
