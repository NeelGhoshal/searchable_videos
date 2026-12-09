import { describe, expect, it } from 'vitest';
import { extForMime, mimeForExt, parseFfprobe } from '../../../src/ingest/probe.js';

const json = (o: unknown): string => JSON.stringify(o);

describe('parseFfprobe', () => {
  it('reads duration, dimensions and the mime type', () => {
    const out = parseFfprobe(
      json({
        format: { duration: '67.133333', format_name: 'mov,mp4,m4a,3gp,3g2,mj2' },
        streams: [{ codec_type: 'audio' }, { codec_type: 'video', width: 720, height: 1280 }],
      }),
      'mp4',
    );
    expect(out).toEqual({ durationMs: 67133, width: 720, height: 1280, mimeType: 'video/mp4' });
  });

  it('returns null dimensions when there is no video stream', () => {
    const out = parseFfprobe(
      json({ format: { duration: '40' }, streams: [{ codec_type: 'audio' }] }),
      'mp4',
    );
    expect(out).toMatchObject({ width: null, height: null });
  });

  it('rejects a missing or zero duration', () => {
    expect(() => parseFfprobe(json({ format: {}, streams: [] }), 'mp4')).toThrow(/duration/);
    expect(() => parseFfprobe(json({ format: { duration: '0' } }), 'mp4')).toThrow(/duration/);
    expect(() => parseFfprobe(json({ format: { duration: 'N/A' } }), 'mp4')).toThrow(/duration/);
  });

  it('maps extensions and MIME types both ways', () => {
    expect(mimeForExt('MP4')).toBe('video/mp4');
    expect(extForMime('video/webm')).toBe('webm');
    expect(extForMime('video/mp4')).toBe('mp4');
    expect(() => mimeForExt('avi')).toThrow();
    expect(() => extForMime('video/x-flv')).toThrow();
  });
});
