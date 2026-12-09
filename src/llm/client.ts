/**
 * Gemini client factory. This is the ONLY file allowed to import
 * `@google/genai` (CLAUDE.md §1.3, enforced by lint).
 */
import {
  GoogleGenAI,
  MediaModality,
  MediaResolution,
  ThinkingLevel,
  type GenerateContentConfig,
  type GoogleGenAIOptions,
  type GenerateContentResponseUsageMetadata,
  type ContentListUnion,
  type File as SdkFile,
} from '@google/genai';
import { requireEnv, type Env } from '../config.js';
import type { LlmBackend } from '../schemas/llmCall.js';
import { httpStatusOf } from './retry.js';
import type {
  FilesClient,
  GenerateRequest,
  LlmClient,
  LlmContents,
  LlmFile,
  LlmUsage,
  MediaResolutionLevel,
  RawGenerateResult,
  RemoteFileState,
  ThinkingLevel as ThinkingLevelName,
} from './types.js';

const THINKING: Record<ThinkingLevelName, ThinkingLevel> = {
  minimal: ThinkingLevel.MINIMAL,
  low: ThinkingLevel.LOW,
  medium: ThinkingLevel.MEDIUM,
  high: ThinkingLevel.HIGH,
};

const MEDIA_RES: Record<MediaResolutionLevel, MediaResolution> = {
  low: MediaResolution.MEDIA_RESOLUTION_LOW,
  medium: MediaResolution.MEDIA_RESOLUTION_MEDIUM,
  high: MediaResolution.MEDIA_RESOLUTION_HIGH,
};

export function usageFromMetadata(
  meta: GenerateContentResponseUsageMetadata | undefined,
): LlmUsage {
  const audio = (meta?.promptTokensDetails ?? [])
    .filter((d) => d.modality === MediaModality.AUDIO)
    .reduce((sum, d) => sum + (d.tokenCount ?? 0), 0);
  const input = (meta?.promptTokenCount ?? 0) + (meta?.toolUsePromptTokenCount ?? 0);
  return {
    inputTokens: input,
    inputAudioTokens: Math.min(audio, input),
    outputTokens: meta?.candidatesTokenCount ?? 0,
    thinkingTokens: meta?.thoughtsTokenCount ?? 0,
    cachedTokens: meta?.cachedContentTokenCount ?? 0,
  };
}

function toConfig(req: GenerateRequest, signal: AbortSignal | undefined): GenerateContentConfig {
  const config: GenerateContentConfig = {};
  if (signal) config.abortSignal = signal;
  if (req.systemInstruction !== undefined) config.systemInstruction = req.systemInstruction;
  if (req.temperature !== undefined) config.temperature = req.temperature;
  if (req.maxOutputTokens !== undefined) config.maxOutputTokens = req.maxOutputTokens;
  if (req.responseMimeType !== undefined) config.responseMimeType = req.responseMimeType;
  if (req.responseJsonSchema !== undefined) config.responseJsonSchema = req.responseJsonSchema;
  if (req.thinkingLevel) config.thinkingConfig = { thinkingLevel: THINKING[req.thinkingLevel] };
  if (req.mediaResolution) config.mediaResolution = MEDIA_RES[req.mediaResolution];
  return config;
}

const toSdkContents = (c: LlmContents): ContentListUnion => c;

const MODELS_PAGE_SIZE = 1000;
const MAX_PAGES = 50;

/** The slice of the SDK `Pager` we rely on (a seam for unit tests). */
export interface PagerLike<T> {
  readonly page: T[];
  hasNextPage(): boolean;
  nextPage(): Promise<T[]>;
}

/**
 * Collect every item across all pages, following page tokens until the server
 * reports no more. Bounded, and abortable between pages.
 */
export async function collectAllPages<T>(
  pager: PagerLike<T>,
  signal?: AbortSignal,
  maxPages: number = MAX_PAGES,
): Promise<T[]> {
  const items: T[] = [...pager.page];
  let pages = 1;
  while (pager.hasNextPage()) {
    signal?.throwIfAborted();
    if (pages >= maxPages) throw new Error(`Pagination did not finish within ${maxPages} pages`);
    items.push(...(await pager.nextPage()));
    pages += 1;
  }
  return items;
}

/**
 * The SDK defaults the Gemini API to `v1`, which does not serve preview models
 * (models.get returns 404 and models.list returns 29 of 68 models, hiding e.g.
 * gemini-3-flash-preview). `v1beta` serves everything, so pin it explicitly.
 * Vertex keeps the SDK default.
 */
export const GEMINI_API_VERSION = 'v1beta';

/** Constructor options for the SDK, derived from env. Pure, so it is unit-tested. */
export function sdkOptionsFor(env: Env): GoogleGenAIOptions & { backend: LlmBackend } {
  const backend: LlmBackend = env.GOOGLE_GENAI_USE_VERTEXAI ? 'vertex' : 'gemini_api';
  return {
    backend,
    ...(backend === 'vertex'
      ? {
          vertexai: true,
          project: requireEnv(env, 'GOOGLE_CLOUD_PROJECT'),
          location: requireEnv(env, 'GOOGLE_CLOUD_LOCATION'),
        }
      : { apiKey: requireEnv(env, 'GEMINI_API_KEY'), apiVersion: GEMINI_API_VERSION }),
    // The SDK retries 5x by default; we own retries so `attempts` is truthful.
    httpOptions: { retryOptions: { attempts: 1 } },
  };
}

/** Builds the real client from validated env: API key, or Vertex via ADC. */
export function createGeminiClient(env: Env): LlmClient {
  const { backend, ...options } = sdkOptionsFor(env);
  const ai = new GoogleGenAI(options);

  return {
    backend,

    async generateContent(req, signal): Promise<RawGenerateResult> {
      const res = await ai.models.generateContent({
        model: req.model,
        contents: toSdkContents(req.contents),
        config: toConfig(req, signal),
      });
      return {
        text: res.text ?? '',
        modelVersion: res.modelVersion ?? null,
        finishReason: res.candidates?.[0]?.finishReason ?? null,
        usage: usageFromMetadata(res.usageMetadata),
      };
    },

    async countTokens(model, contents, signal) {
      const res = await ai.models.countTokens({
        model,
        contents: toSdkContents(contents),
        ...(signal ? { config: { abortSignal: signal } } : {}),
      });
      return res.totalTokens ?? 0;
    },

    async listModels(signal) {
      const pager = await ai.models.list({
        config: { pageSize: MODELS_PAGE_SIZE, ...(signal ? { abortSignal: signal } : {}) },
      });
      const models = await collectAllPages(pager, signal);
      return [...new Set(models.flatMap((m) => (m.name ? [m.name.replace(/^models\//, '')] : [])))];
    },

    async modelExists(model, signal) {
      try {
        await ai.models.get({
          model,
          ...(signal ? { config: { abortSignal: signal } } : {}),
        });
        return true;
      } catch (err) {
        if (httpStatusOf(err) === 404) return false;
        throw err;
      }
    },
  };
}

/** Thrown on Vertex, where the Files API does not exist (P8 uses GCS instead). */
export class FilesApiUnavailableError extends Error {
  readonly code = 'files_api_unavailable';
  constructor() {
    super('The Files API is only available on the Gemini Developer API, not on Vertex');
    this.name = 'FilesApiUnavailableError';
  }
}

function fileState(state: string | undefined): RemoteFileState {
  if (state === 'ACTIVE' || state === 'FAILED') return state;
  return 'PROCESSING';
}

/** Maps an SDK `File` to `LlmFile`. Pure, so it is unit-tested. */
export function llmFileFromSdk(file: SdkFile): LlmFile {
  if (!file.name || !file.uri) throw new Error('Files API returned a file without name or uri');
  const expires = file.expirationTime ? new Date(file.expirationTime) : null;
  const size = file.sizeBytes === undefined ? null : Number(file.sizeBytes);
  return {
    name: file.name,
    uri: file.uri,
    mimeType: file.mimeType ?? null,
    state: fileState(file.state),
    expiresAt: expires && !Number.isNaN(expires.getTime()) ? expires : null,
    sizeBytes: size !== null && Number.isFinite(size) ? size : null,
    errorMessage: file.error?.message ?? null,
  };
}

/** The Files API client. Gemini Developer API only; every call throws on Vertex. */
export function createGeminiFilesClient(env: Env): FilesClient {
  const { backend, ...options } = sdkOptionsFor(env);
  if (backend === 'vertex') {
    const fail = (): Promise<never> => Promise.reject(new FilesApiUnavailableError());
    return { backend, upload: fail, get: fail };
  }
  const ai = new GoogleGenAI(options);
  return {
    backend,
    async upload(req, signal) {
      const file = await ai.files.upload({
        file: req.path,
        config: {
          mimeType: req.mimeType,
          ...(req.displayName ? { displayName: req.displayName } : {}),
          ...(signal ? { abortSignal: signal } : {}),
        },
      });
      return llmFileFromSdk(file);
    },
    async get(name, signal) {
      const file = await ai.files.get({
        name,
        ...(signal ? { config: { abortSignal: signal } } : {}),
      });
      return llmFileFromSdk(file);
    },
  };
}
