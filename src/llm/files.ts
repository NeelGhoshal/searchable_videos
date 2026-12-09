/**
 * Files API upload with polling, behind src/llm (CLAUDE.md §1.3).
 *
 * Files API calls are free and are NOT written to `llm_calls`: the frozen
 * `LlmPurpose` enum has no files purpose, and the budget guard has nothing to
 * guard. They are logged through pino instead.
 */
import type { Logger } from 'pino';
import { config, type Env } from '../config.js';
import { createGeminiFilesClient } from './client.js';
import { createLogger, redactSecrets } from './logger.js';
import { withRetry, type RetryOptions } from './retry.js';
import type { FilesClient, UploadFileRequest } from './types.js';

/** Files are deleted 48h after upload. */
export const FILES_TTL_MS = 48 * 60 * 60 * 1000;
export const DEFAULT_UPLOAD_TIMEOUT_MS = 300_000;
export const DEFAULT_POLL_INTERVAL_MS = 2_000;
export const DEFAULT_POLL_TIMEOUT_MS = 180_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

export interface FilesContext {
  files: FilesClient;
  logger: Logger;
  retry?: Omit<RetryOptions, 'signal' | 'onRetry'>;
  /** Wall-clock limit for one upload attempt. */
  uploadTimeoutMs?: number;
  pollIntervalMs?: number;
  /** How long to wait for the file to become ACTIVE after the upload returns. */
  pollTimeoutMs?: number;
  now?: () => number;
  /** Seam for tests. Must reject when `signal` aborts. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export function createFilesContext(env: Env = config()): FilesContext {
  return { files: createGeminiFilesClient(env), logger: createLogger(env.LOG_LEVEL) };
}

export class FileProcessingFailedError extends Error {
  readonly code = 'file_processing_failed';
  constructor(name: string, detail: string | null) {
    super(`Files API failed to process ${name}${detail ? `: ${detail}` : ''}`);
    this.name = 'FileProcessingFailedError';
  }
}

export class FileActivationTimeoutError extends Error {
  readonly code = 'file_activation_timeout';
  constructor(name: string, waitedMs: number) {
    super(`Files API file ${name} was not ACTIVE after ${Math.round(waitedMs / 1000)}s`);
    this.name = 'FileActivationTimeoutError';
  }
}

export interface UploadedFile {
  /** `files/<id>` */
  name: string;
  uri: string;
  mimeType: string;
  /** The service's `expirationTime`; `uploadStart + 48h` when it is not reported. */
  expiresAt: Date;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason as Error);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason as Error);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function errText(err: unknown): string {
  return redactSecrets(err instanceof Error ? `${err.name}: ${err.message}` : String(err)).slice(
    0,
    500,
  );
}

/**
 * Uploads one local file and waits until it is ACTIVE.
 * - The upload is retried with backoff on 429/5xx/ECONNRESET (each attempt has
 *   its own timeout); polling reads are retried the same way.
 * - Polling stops with FileProcessingFailedError (state FAILED) or
 *   FileActivationTimeoutError. The abort signal stops everything.
 * Throws on any failure; the caller decides about fallbacks.
 */
export async function uploadAndWaitActive(
  ctx: FilesContext,
  req: UploadFileRequest,
  opts: { signal?: AbortSignal; subjectRef?: string } = {},
): Promise<UploadedFile> {
  const clock = ctx.now ?? Date.now;
  const sleep = ctx.sleep ?? defaultSleep;
  const started = clock();
  const withTimeout = (ms: number): AbortSignal =>
    AbortSignal.any([...(opts.signal ? [opts.signal] : []), AbortSignal.timeout(ms)]);
  const retry = { ...ctx.retry, signal: opts.signal };

  let attempts = 0;
  let file = await withRetry(
    () => {
      attempts += 1;
      return ctx.files.upload(req, withTimeout(ctx.uploadTimeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS));
    },
    {
      ...retry,
      onRetry: ({ error, attemptNumber, retryDelayMs }) => {
        ctx.logger.warn(
          { subjectRef: opts.subjectRef, attemptNumber, retryDelayMs, err: errText(error) },
          'files upload retrying',
        );
      },
    },
  );

  const pollIntervalMs = ctx.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const pollTimeoutMs = ctx.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS;
  const pollStarted = clock();
  while (file.state !== 'ACTIVE') {
    if (file.state === 'FAILED') throw new FileProcessingFailedError(file.name, file.errorMessage);
    const waited = clock() - pollStarted;
    if (waited >= pollTimeoutMs) throw new FileActivationTimeoutError(file.name, waited);
    await sleep(pollIntervalMs, opts.signal);
    const name = file.name;
    file = await withRetry(
      () => ctx.files.get(name, withTimeout(DEFAULT_REQUEST_TIMEOUT_MS)),
      retry,
    );
  }

  const mimeType = file.mimeType ?? req.mimeType;
  // The 48h clock starts when the upload starts, not when the file turns ACTIVE.
  const expiresAt = file.expiresAt ?? new Date(started + FILES_TTL_MS);
  ctx.logger.info(
    {
      subjectRef: opts.subjectRef,
      fileName: file.name,
      attempts,
      latencyMs: clock() - started,
      expiresAt: expiresAt.toISOString(),
    },
    'files upload ok',
  );
  return { name: file.name, uri: file.uri, mimeType, expiresAt };
}
