import { describe, expect, it } from 'vitest';
import { MVP_TENANT_ID } from '../../../src/db/constants.js';
import { rowToVideoRecord } from '../../../src/db/videoStore.js';

const base = {
  id: '3f2b1c4d-8e5a-4b7c-9d0e-1a2b3c4d5e6f',
  tenant_id: MVP_TENANT_ID,
  external_key: 'dQw4w9WgXcQ',
  source_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  content_sha256: 'a'.repeat(64),
  bytes: '1234567890123', // pg returns int8 as a string
  duration_ms: 61_500,
  width: 1280,
  height: 720,
  mime_type: 'video/mp4',
  remote_backend: null,
  remote_name: null,
  remote_uri: null,
  remote_expires_at: null,
  created_at: new Date('2026-12-09T00:00:00Z'),
  updated_at: new Date('2026-12-09T00:00:01Z'),
};

describe('MVP_TENANT_ID', () => {
  it('is an RFC 9562 UUID (v4, variant 10xx)', () => {
    expect(MVP_TENANT_ID).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });
});

describe('rowToVideoRecord', () => {
  it('converts int8 bytes to a number and maps columns to the C3 record', () => {
    const rec = rowToVideoRecord(base);
    expect(rec.bytes).toBe(1_234_567_890_123);
    expect(rec).toMatchObject({
      tenantId: MVP_TENANT_ID,
      externalKey: 'dQw4w9WgXcQ',
      durationMs: 61_500,
      remote: null,
    });
  });

  it('rejects bytes beyond the safe integer range', () => {
    expect(() => rowToVideoRecord({ ...base, bytes: '9007199254740993' })).toThrow(RangeError);
  });

  it('maps the four remote_* columns to one RemoteFile', () => {
    const expiresAt = new Date('2026-12-11T00:00:00Z');
    const rec = rowToVideoRecord({
      ...base,
      remote_backend: 'gemini_files',
      remote_name: 'files/abc',
      remote_uri: 'https://generativelanguage.googleapis.com/v1beta/files/abc',
      remote_expires_at: expiresAt,
    });
    expect(rec.remote).toEqual({
      backend: 'gemini_files',
      name: 'files/abc',
      uri: 'https://generativelanguage.googleapis.com/v1beta/files/abc',
      expiresAt,
    });
  });

  it('maps a youtube_url fallback with null name and expiry', () => {
    const rec = rowToVideoRecord({
      ...base,
      remote_backend: 'youtube_url',
      remote_uri: base.source_url,
    });
    expect(rec.remote).toEqual({
      backend: 'youtube_url',
      name: null,
      uri: base.source_url,
      expiresAt: null,
    });
  });
});
