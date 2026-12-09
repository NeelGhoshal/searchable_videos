import { describe, expect, it } from 'vitest';
import {
  MAX_SERVING_LEVEL,
  SERVING_LEVEL,
  relaxSchema,
  servingSchema,
  shortenDescription,
} from '../../../src/llm/servingSchema.js';
import { buildDescribeRequest } from '../../../src/describe/request.js';
import { parsePrompt } from '../../../src/describe/prompt.js';
import {
  VideoDescription,
  videoDescriptionJsonSchema,
} from '../../../src/schemas/videoDescription.js';
import { makeVideo, validDescription } from '../describe/helpers.js';

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Every schema node, with its path. Property names are data, not keywords. */
function nodes(node: unknown, at = '#', out: Array<[string, Json]> = []): Array<[string, Json]> {
  if (!isObj(node)) return out;
  out.push([at, node]);
  if (isObj(node.properties)) {
    for (const [k, v] of Object.entries(node.properties)) nodes(v, `${at}/${k}`, out);
  }
  if ('items' in node) nodes(node.items, `${at}/items`, out);
  if (Array.isArray(node.anyOf)) node.anyOf.forEach((v, i) => nodes(v, `${at}/anyOf/${i}`, out));
  return out;
}

/** Independent reference: the contract schema minus the given keywords, node by node. */
function without(node: unknown, drop: string[]): unknown {
  if (Array.isArray(node)) return node.map((n) => without(n, drop));
  if (!isObj(node)) return node;
  const out: Json = {};
  for (const [k, v] of Object.entries(node)) {
    if (drop.includes(k)) continue;
    if (k === 'properties' && isObj(v)) {
      out[k] = Object.fromEntries(Object.entries(v).map(([n, c]) => [n, without(c, drop)]));
    } else if (k === 'enum' || k === 'required') out[k] = v;
    else out[k] = without(v, drop);
  }
  return out;
}

const countKey = (schema: unknown, key: string): number =>
  nodes(schema).filter(([, n]) => key in n).length;

describe('servingSchema (the schema sent to Gemini)', () => {
  const contract = videoDescriptionJsonSchema();
  const served = servingSchema(contract);

  it('strips exactly maxItems and minItems, and nothing else', () => {
    expect(SERVING_LEVEL).toBe(1);
    expect(served).toEqual(without(contract, ['maxItems', 'minItems']));
    expect(countKey(contract, 'maxItems')).toBeGreaterThan(0);
    expect(countKey(served, 'maxItems')).toBe(0);
    expect(countKey(served, 'minItems')).toBe(0);
    // numeric and string bounds are kept at this level
    for (const key of ['minimum', 'maximum', 'minLength', 'maxLength', 'description']) {
      expect(countKey(served, key), key).toBe(countKey(contract, key));
    }
  });

  it('keeps property names, required, enums, types and nullability', () => {
    const cNodes = nodes(contract);
    const sNodes = nodes(served);
    expect(sNodes.map(([p]) => p)).toEqual(cNodes.map(([p]) => p));
    for (const [i, [path, c]] of cNodes.entries()) {
      const s = sNodes[i]?.[1] ?? {};
      expect(s.required, path).toEqual(c.required);
      expect(s.enum, path).toEqual(c.enum);
      expect(s.type, path).toEqual(c.type);
      expect(s.additionalProperties, path).toEqual(c.additionalProperties);
      expect(s.anyOf, path).toEqual(c.anyOf);
      expect(Object.keys((s.properties ?? {}) as Json), path).toEqual(
        Object.keys((c.properties ?? {}) as Json),
      );
    }
    expect(served.required).toEqual(Object.keys(VideoDescription.shape));
  });

  it('returns a fresh copy and does not modify its input', () => {
    const before = structuredClone(contract);
    const a = servingSchema(contract);
    expect(contract).toEqual(before);
    (a.properties as Json).title = 'mutated';
    const b = servingSchema(contract);
    expect(b).toEqual(served);
    expect(b).not.toBe(a);
    // nested objects are not shared with the input either
    const sharedWith = (x: unknown, y: unknown): boolean => x === y;
    expect(sharedWith((b.properties as Json).summary, (contract.properties as Json).summary)).toBe(
      false,
    );
  });

  it('does not treat a property NAME as a keyword', () => {
    const schema = {
      type: 'object',
      properties: {
        maxItems: { type: 'integer', minimum: 1, maximum: 5 },
        format: { type: 'string', maxLength: 3, description: 'First. Second.' },
      },
      required: ['maxItems', 'format'],
      additionalProperties: false,
    };
    for (const level of [1, 2, 3, 4, 5]) {
      const out = relaxSchema(schema, level);
      expect(Object.keys(out.properties as Json), `level ${level}`).toEqual(['maxItems', 'format']);
      expect(out.required).toEqual(['maxItems', 'format']);
    }
  });

  it('still lets the full contract be enforced by zod: the stripped limits are in zod', () => {
    const tooMany = {
      ...validDescription(),
      topics: Array.from({ length: 11 }, (_, i) => `t${i}`),
    };
    expect(VideoDescription.safeParse(tooMany).success).toBe(false);
  });

  it('is what the describe request sends', () => {
    const req = buildDescribeRequest({
      model: 'gemini-4-neon',
      prompt: parsePrompt('---\nversion: describe.v1\n---\nBody.'),
      video: makeVideo(1),
      durationSec: 100,
    });
    expect(req.responseJsonSchema).toEqual(servingSchema(contract));
    expect(countKey(req.responseJsonSchema, 'maxItems')).toBe(0);
  });
});

describe('relaxSchema levels', () => {
  const contract = videoDescriptionJsonSchema();

  it('level 0 is an unchanged copy', () => {
    const out = relaxSchema(contract, 0);
    expect(out).toEqual(contract);
    expect(out).not.toBe(contract);
  });

  it('each level strips its keywords cumulatively', () => {
    expect(relaxSchema(contract, 2)).toEqual(
      without(contract, ['maxItems', 'minItems', 'minimum', 'maximum', 'minLength', 'maxLength']),
    );
    const l3 = relaxSchema(contract, 3);
    for (const key of ['format', 'pattern']) expect(countKey(l3, key)).toBe(0);
    const l4 = relaxSchema(contract, 4);
    const longest = Math.max(
      ...nodes(l4).map(([, n]) => (typeof n.description === 'string' ? n.description.length : 0)),
    );
    expect(longest).toBeLessThanOrEqual(80);
    expect(countKey(relaxSchema(contract, 5), 'description')).toBe(0);
  });

  it('rejects an invalid level', () => {
    expect(() => relaxSchema(contract, -1)).toThrow(RangeError);
    expect(() => relaxSchema(contract, MAX_SERVING_LEVEL + 1)).toThrow(RangeError);
    expect(() => relaxSchema(contract, 1.5)).toThrow(RangeError);
  });
});

describe('shortenDescription', () => {
  it('keeps the first sentence and caps the length', () => {
    expect(shortenDescription('One. Two. Three.')).toBe('One.');
    expect(shortenDescription('No full stop')).toBe('No full stop');
    expect(shortenDescription(`${'a'.repeat(200)}.`).length).toBe(80);
  });
});
