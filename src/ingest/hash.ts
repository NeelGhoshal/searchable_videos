import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Readable, Writable } from 'node:stream';

export interface HashResult {
  /** 64 lowercase hex characters. */
  sha256: string;
  bytes: number;
}

/**
 * A pass-through stream that hashes and counts what flows through it, so the
 * sha256 is computed in-stream with no second read of the file.
 */
export function createHashingTransform(): {
  stream: Transform;
  digest: () => HashResult;
} {
  const hash = createHash('sha256');
  let bytes = 0;
  let result: HashResult | undefined;
  const stream = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      hash.update(chunk);
      bytes += chunk.length;
      cb(null, chunk);
    },
  });
  return {
    stream,
    digest: () => {
      result ??= { sha256: hash.digest('hex'), bytes };
      return result;
    },
  };
}

/** Copies `source` to `sink` through the hasher (stream/promises.pipeline). */
export async function pipeHashed(
  source: Readable,
  sink: Writable,
  signal?: AbortSignal,
): Promise<HashResult> {
  const hasher = createHashingTransform();
  await pipeline(source, hasher.stream, sink, signal ? { signal } : {});
  return hasher.digest();
}

/** One streaming pass over a file already on disk (used for merged downloads). */
export async function hashFile(path: string, signal?: AbortSignal): Promise<HashResult> {
  const hasher = createHashingTransform();
  const sink = new Transform({
    transform(_chunk, _enc, cb) {
      cb();
    },
  });
  await pipeline(createReadStream(path), hasher.stream, sink, signal ? { signal } : {});
  return hasher.digest();
}
