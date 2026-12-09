import { describe, expect, it, vi } from 'vitest';
import { llmFileFromSdk, createGeminiFilesClient } from '../../../src/llm/client.js';
import {
  FILES_TTL_MS,
  FileActivationTimeoutError,
  FileProcessingFailedError,
  uploadAndWaitActive,
  type FilesContext,
} from '../../../src/llm/files.js';
import type { FilesClient, LlmFile, UploadFileRequest } from '../../../src/llm/types.js';
import { parseEnv } from '../../../src/config.js';
import { Writable } from 'node:stream';
import { createLogger } from '../../../src/llm/logger.js';
import { httpError, silentLogger } from './helpers.js';

const REQ: UploadFileRequest = { path: '/x/y.mp4', mimeType: 'video/mp4', displayName: 'k' };
const file = (over: Partial<LlmFile> = {}): LlmFile => ({
  name: 'files/abc',
  uri: 'https://generativelanguage.googleapis.com/v1beta/files/abc',
  mimeType: 'video/mp4',
  state: 'ACTIVE',
  expiresAt: new Date('2026-12-11T10:00:00Z'),
  sizeBytes: 10,
  errorMessage: null,
  ...over,
});

function fakeFiles(uploads: Array<LlmFile | Error>, gets: Array<LlmFile | Error> = []) {
  const calls = { upload: 0, get: 0, signals: [] as Array<AbortSignal | undefined> };
  const next = (list: Array<LlmFile | Error>, i: number): Promise<LlmFile> => {
    const v = list[Math.min(i, list.length - 1)];
    return v instanceof Error || v === undefined
      ? Promise.reject(v ?? new Error('empty'))
      : Promise.resolve(v);
  };
  const client: FilesClient = {
    backend: 'gemini_api',
    upload: (_r, signal) => {
      calls.signals.push(signal);
      return next(uploads, calls.upload++);
    },
    get: (_n, signal) => {
      calls.signals.push(signal);
      return next(gets, calls.get++);
    },
  };
  return { client, calls };
}

const ctxFor = (files: FilesClient, over: Partial<FilesContext> = {}): FilesContext => ({
  files,
  logger: silentLogger,
  retry: { retries: 2, minTimeoutMs: 1, maxTimeoutMs: 2 },
  pollIntervalMs: 10,
  sleep: () => Promise.resolve(),
  ...over,
});

describe('uploadAndWaitActive', () => {
  it('returns immediately when the upload is already ACTIVE', async () => {
    const { client, calls } = fakeFiles([file()]);
    const out = await uploadAndWaitActive(ctxFor(client), REQ);
    expect(out).toEqual({
      name: 'files/abc',
      uri: 'https://generativelanguage.googleapis.com/v1beta/files/abc',
      mimeType: 'video/mp4',
      expiresAt: new Date('2026-12-11T10:00:00Z'),
    });
    expect(calls.get).toBe(0);
  });

  it('polls through PROCESSING until ACTIVE', async () => {
    const { client, calls } = fakeFiles(
      [file({ state: 'PROCESSING' })],
      [file({ state: 'PROCESSING' }), file({ state: 'ACTIVE' })],
    );
    const sleep = vi.fn(() => Promise.resolve());
    await uploadAndWaitActive(ctxFor(client, { sleep }), REQ);
    expect(calls.get).toBe(2);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(10, undefined);
  });

  it('throws FileProcessingFailedError when the file ends FAILED', async () => {
    const { client } = fakeFiles(
      [file({ state: 'PROCESSING' })],
      [file({ state: 'FAILED', errorMessage: 'bad codec' })],
    );
    await expect(uploadAndWaitActive(ctxFor(client), REQ)).rejects.toThrow(
      FileProcessingFailedError,
    );
    await expect(uploadAndWaitActive(ctxFor(client), REQ)).rejects.toThrow(/bad codec/);
  });

  it('times out when the file never becomes ACTIVE', async () => {
    let t = 0;
    const { client } = fakeFiles([file({ state: 'PROCESSING' })], [file({ state: 'PROCESSING' })]);
    const ctx = ctxFor(client, {
      now: () => t,
      sleep: (ms) => {
        t += ms;
        return Promise.resolve();
      },
      pollIntervalMs: 1000,
      pollTimeoutMs: 5000,
    });
    await expect(uploadAndWaitActive(ctx, REQ)).rejects.toThrow(FileActivationTimeoutError);
  });

  it('retries a 503 upload and then succeeds', async () => {
    const { client, calls } = fakeFiles([httpError(503), file()]);
    await uploadAndWaitActive(ctxFor(client), REQ);
    expect(calls.upload).toBe(2);
  });

  it('does not retry a 400 upload', async () => {
    const { client, calls } = fakeFiles([httpError(400), file()]);
    await expect(uploadAndWaitActive(ctxFor(client), REQ)).rejects.toThrow('HTTP 400');
    expect(calls.upload).toBe(1);
  });

  it('propagates the caller AbortSignal into every request and stops polling on abort', async () => {
    const ac = new AbortController();
    const { client, calls } = fakeFiles(
      [file({ state: 'PROCESSING' })],
      [file({ state: 'PROCESSING' })],
    );
    const ctx = ctxFor(client, {
      sleep: (_ms, signal) => {
        ac.abort(new Error('stop'));
        return signal?.aborted ? Promise.reject(signal.reason as Error) : Promise.resolve();
      },
    });
    await expect(uploadAndWaitActive(ctx, REQ, { signal: ac.signal })).rejects.toThrow('stop');
    expect(calls.signals[0]?.aborted).toBe(true); // derived from ac.signal
    expect(calls.get).toBe(0);
  });

  it('falls back to now + 48h when the service reports no expiry', async () => {
    const { client } = fakeFiles([file({ expiresAt: null })]);
    const out = await uploadAndWaitActive(ctxFor(client, { now: () => 1_000_000 }), REQ);
    expect(out.expiresAt.getTime()).toBe(1_000_000 + FILES_TTL_MS);
  });

  it('starts the fallback 48h clock at the upload start, not at ACTIVE (P1 L2)', async () => {
    let t = 1_000_000;
    const { client } = fakeFiles(
      [file({ state: 'PROCESSING', expiresAt: null })],
      [file({ state: 'PROCESSING', expiresAt: null }), file({ expiresAt: null })],
    );
    const ctx = ctxFor(client, {
      now: () => t,
      sleep: (ms) => {
        t += ms; // processing takes a while
        return Promise.resolve();
      },
      pollIntervalMs: 60_000,
    });
    const out = await uploadAndWaitActive(ctx, REQ);
    expect(t).toBeGreaterThan(1_000_000);
    expect(out.expiresAt.getTime()).toBe(1_000_000 + FILES_TTL_MS);
  });

  it('logs the file name as fileName so it does not shadow the logger name (P1 L3)', async () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _enc, cb) {
        lines.push(chunk.toString());
        cb();
      },
    });
    const { client } = fakeFiles([file()]);
    await uploadAndWaitActive(ctxFor(client, { logger: createLogger('info', sink) }), REQ);
    const entry = JSON.parse(lines.join('')) as Record<string, unknown>;
    expect(entry.name).toBe('llm');
    expect(entry.fileName).toBe('files/abc');
  });
});

describe('Files API client mapping', () => {
  it('maps an SDK File to LlmFile', () => {
    const out = llmFileFromSdk({
      name: 'files/abc',
      uri: 'https://x/files/abc',
      mimeType: 'video/mp4',
      sizeBytes: '12345',
      state: 'ACTIVE' as never,
      expirationTime: '2026-12-11T10:00:00Z',
    });
    expect(out).toEqual({
      name: 'files/abc',
      uri: 'https://x/files/abc',
      mimeType: 'video/mp4',
      state: 'ACTIVE',
      expiresAt: new Date('2026-12-11T10:00:00Z'),
      sizeBytes: 12345,
      errorMessage: null,
    });
    expect(
      llmFileFromSdk({ name: 'files/a', uri: 'u', state: 'STATE_UNSPECIFIED' as never }).state,
    ).toBe('PROCESSING');
    expect(() => llmFileFromSdk({ name: 'files/a' })).toThrow(/without name or uri/);
  });

  it('is unavailable on Vertex, so ingest falls back to the YouTube URL', async () => {
    const env = parseEnv({
      GOOGLE_GENAI_USE_VERTEXAI: 'true',
      GOOGLE_CLOUD_PROJECT: 'p',
      GOOGLE_CLOUD_LOCATION: 'us-central1',
    });
    const files = createGeminiFilesClient(env);
    await expect(files.upload(REQ)).rejects.toThrow(/not on Vertex/);
  });
});
