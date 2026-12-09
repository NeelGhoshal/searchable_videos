import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { commitVideoFile, pickDownloadedFile, ytDlpArgs } from '../../../src/ingest/download.js';
import { hashFile, pipeHashed } from '../../../src/ingest/hash.js';
import { makeTempDir } from './helpers.js';

const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

let tmp: Awaited<ReturnType<typeof makeTempDir>>;
beforeEach(async () => {
  tmp = await makeTempDir();
});
afterEach(async () => {
  await tmp.cleanup();
});

describe('in-stream hashing', () => {
  it('hashes and counts while copying, matching a one-shot sha256', async () => {
    const chunks = [Buffer.from('hello '), Buffer.alloc(100_000, 7), Buffer.from('world')];
    const whole = Buffer.concat(chunks);
    const out = join(tmp.dir, 'out.bin');
    const result = await pipeHashed(Readable.from(chunks), createWriteStream(out));
    expect(result).toEqual({ sha256: sha(whole), bytes: whole.length });
    expect((await readFile(out)).equals(whole)).toBe(true);
  });

  it('hashes an empty stream', async () => {
    const sink = new Writable({
      write: (_c, _e, cb) => {
        cb();
      },
    });
    const result = await pipeHashed(Readable.from([]), sink);
    expect(result).toEqual({ sha256: sha(Buffer.alloc(0)), bytes: 0 });
  });

  it('rejects when the source errors, and when aborted', async () => {
    const sink = new Writable({
      write: (_c, _e, cb) => {
        cb();
      },
    });
    const bad = new Readable({
      read() {
        this.destroy(new Error('socket closed'));
      },
    });
    await expect(pipeHashed(bad, sink)).rejects.toThrow('socket closed');
    const ac = new AbortController();
    ac.abort(new Error('stop'));
    await expect(pipeHashed(Readable.from([Buffer.from('x')]), sink, ac.signal)).rejects.toThrow();
  });

  it('hashFile makes one pass over a file on disk', async () => {
    const body = Buffer.from('merged output');
    const path = join(tmp.dir, 'm.mp4');
    await writeFile(path, body);
    expect(await hashFile(path)).toEqual({ sha256: sha(body), bytes: body.length });
  });
});

describe('commitVideoFile', () => {
  it('moves the file to <sha>.<ext> and leaves no part file', async () => {
    const src = join(tmp.dir, 'video.mp4');
    const body = Buffer.from('some mp4 bytes');
    await writeFile(src, body);
    const dest = join(tmp.dir, 'videos');
    const res = await commitVideoFile(src, dest, 'mp4');
    expect(res).toMatchObject({ sha256: sha(body), bytes: body.length, ext: 'mp4', reused: false });
    expect(res.path).toBe(join(dest, `${sha(body)}.mp4`));
    expect((await readFile(res.path)).equals(body)).toBe(true);
    const { readdir } = await import('node:fs/promises');
    expect(await readdir(dest)).toEqual([`${sha(body)}.mp4`]);
  });

  it('reports reused when the same bytes are already stored', async () => {
    const src = join(tmp.dir, 'video.mp4');
    await writeFile(src, 'same');
    const dest = join(tmp.dir, 'videos');
    expect((await commitVideoFile(src, dest, 'mp4')).reused).toBe(false);
    expect((await commitVideoFile(src, dest, 'mp4')).reused).toBe(true);
  });
});

describe('yt-dlp helpers', () => {
  it('passes the URL after `--` so IDs that start with a dash are safe', () => {
    const args = ytDlpArgs('https://www.youtube.com/watch?v=-Rvwe41n4_M', 'out/video.%(ext)s');
    expect(args.slice(-2)).toEqual(['--', 'https://www.youtube.com/watch?v=-Rvwe41n4_M']);
    expect(args).toContain('res:720,vcodec:h264,acodec:aac');
    expect(args).toContain('--no-playlist');
  });

  it('picks the finished file, not format sidecars or part files', async () => {
    await writeFile(join(tmp.dir, 'video.f136.mp4'), Buffer.alloc(500));
    await writeFile(join(tmp.dir, 'video.f140-16.m4a'), Buffer.alloc(300));
    await writeFile(join(tmp.dir, 'video.mp4.part'), Buffer.alloc(900));
    await writeFile(join(tmp.dir, 'video.mp4'), Buffer.alloc(100));
    expect(await pickDownloadedFile(tmp.dir)).toBe(join(tmp.dir, 'video.mp4'));
  });

  it('fails when nothing was produced', async () => {
    await expect(pickDownloadedFile(tmp.dir)).rejects.toThrow(/no output/);
  });
});
