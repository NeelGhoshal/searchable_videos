/**
 * P2 gold labels (docs/gates/P2.md "Gold (T3)", ADR-004 §1).
 *
 * - Pre-label: `MODEL_GOLD` watches each gold video once and writes a draft
 *   `eval/gold/<key>.prelabel.json`. The human corrects it into `<key>.json`.
 * - Validate: a gold file must parse as VideoDescription v1 and pass the frozen
 *   semantic checks S1–S6 (imported from the contract, not reimplemented).
 * - Metrics: pure functions that score a candidate description against gold.
 *
 * Eval never reads `prompts/describe*` or the manifest annotation columns.
 */
import { access, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import pLimit from 'p-limit';
import { z } from 'zod';
import {
  countTokens,
  estimateCostUsd,
  generate,
  type GenerateRequest,
  type LlmContext,
  type LlmPart,
} from '../llm/index.js';
import { servingSchema } from '../llm/servingSchema.js';
import {
  SCHEMA_VERSION,
  VideoDescription,
  durationSecFromMs,
  schemaCheckErrors,
  semanticChecks,
  videoDescriptionJsonSchema,
  type CheckError,
  type Remark,
} from '../schemas/videoDescription.js';
import { VideoKey, type VideoRecord, type VideoStore } from '../schemas/video.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** The 5 gold videos, picked by the architect (docs/gates/P2.md). */
export const GOLD_VIDEO_KEYS = [
  'GH2-Up8SLCc',
  'fFbz5_pRUg8',
  'K0DIOfuEsXA',
  'GG2MLcR9OnE',
  'Sdu72xtLHaw',
] as const;

/** A complaint matches a gold complaint when the aspect is equal and the start is this close. */
export const COMPLAINT_MATCH_WINDOW_SEC = 15;

/** P2 gate thresholds (CLAUDE.md §6). */
export const GOLD_THRESHOLDS = { aspectPolarityAccuracy: 0.85, complaintRecall: 0.8 } as const;

export const PRELABEL_MAX_OUTPUT_TOKENS = 8192;
/** Expected output (answer + thinking) per video, for the dry-run estimate. */
export const PRELABEL_EXPECTED_OUTPUT_TOKENS = 4096;
/** Refuse a Files API file that expires within this window. */
export const MIN_REMOTE_TTL_MS = 60 * 60 * 1000;

const prelabelFile = (key: string): string => `${key}.prelabel.json`;
const goldFile = (key: string): string => `${key}.json`;
export const GOLD_INDEX_FILE = 'index.jsonl';

// ---------------------------------------------------------------------------
// Prompt file
// ---------------------------------------------------------------------------

export interface GoldPrompt {
  /** Front-matter `version:`, for example `gold.v1`. */
  version: string;
  /** The system instruction: the file without its front matter. */
  body: string;
}

const FRONT_MATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/;

export function parseGoldPrompt(text: string): GoldPrompt {
  const match = FRONT_MATTER_RE.exec(text);
  const version = /^version:\s*(\S+)\s*$/m.exec(match?.[1] ?? '')?.[1];
  const body = match?.[2]?.trim();
  if (version === undefined || body === undefined || body === '') {
    throw new Error('gold prompt needs a front matter block with `version:` and a non-empty body');
  }
  return { version, body };
}

export async function loadGoldPrompt(path: string): Promise<GoldPrompt> {
  return parseGoldPrompt(await readFile(path, 'utf8'));
}

// ---------------------------------------------------------------------------
// Pre-label
// ---------------------------------------------------------------------------

/**
 * The video part for a stored video. Throws when ingest has not uploaded it
 * or the Files API copy is about to expire (run `pnpm ingest` first).
 */
export function videoPartFor(video: VideoRecord, now: Date): LlmPart {
  const remote = video.remote;
  if (remote === null) {
    throw new Error(`${video.externalKey} has no remote file; run pnpm ingest first`);
  }
  if (
    remote.backend === 'gemini_files' &&
    remote.expiresAt !== null &&
    remote.expiresAt.getTime() - now.getTime() < MIN_REMOTE_TTL_MS
  ) {
    throw new Error(
      `${video.externalKey}: Files API copy expires at ${remote.expiresAt.toISOString()}; run pnpm ingest first`,
    );
  }
  return remote.backend === 'youtube_url'
    ? { fileData: { fileUri: remote.uri } }
    : { fileData: { fileUri: remote.uri, mimeType: video.mimeType } };
}

/** Request order: system prompt, schema, video, variable text (docs/gates/P2.md). */
export function buildPrelabelRequest(
  model: string,
  prompt: GoldPrompt,
  video: VideoRecord,
  now: Date,
): GenerateRequest {
  const durationSec = durationSecFromMs(video.durationMs);
  return {
    model,
    systemInstruction: prompt.body,
    contents: [
      videoPartFor(video, now),
      {
        text: `The video is ${durationSec} seconds long. Write the reference description now.`,
      },
    ],
    responseMimeType: 'application/json',
    responseJsonSchema: servingSchema(videoDescriptionJsonSchema()),
    thinkingLevel: 'medium',
    maxOutputTokens: PRELABEL_MAX_OUTPUT_TOKENS,
  };
}

export type ParsedPrelabel =
  | { ok: true; description: VideoDescription; checkErrors: CheckError[] }
  | { ok: false; errors: CheckError[] };

/**
 * JSON-parse, overwrite `durationSec` with the probed value (as describe does),
 * validate against v1, then run S1–S6. A semantic failure still returns the
 * description: the human corrects it.
 */
export function parsePrelabelOutput(text: string, durationSec: number): ParsedPrelabel {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, errors: [{ code: 'schema', path: '', message: `not JSON: ${message}` }] };
  }
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    raw = { ...(raw as Record<string, unknown>), durationSec };
  }
  const parsed = VideoDescription.safeParse(raw);
  if (!parsed.success) return { ok: false, errors: schemaCheckErrors(parsed.error) };
  return {
    ok: true,
    description: parsed.data,
    checkErrors: semanticChecks(parsed.data, durationSec),
  };
}

/** Pretty JSON with a trailing newline, as stored under eval/gold. */
export const serializeDescription = (d: VideoDescription): string =>
  `${JSON.stringify(d, null, 2)}\n`;

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function writeAtomic(path: string, content: string): Promise<void> {
  const tmp = `${path}.tmp`;
  await writeFile(tmp, content, 'utf8');
  await rename(tmp, path);
}

/**
 * - `written`: `<key>.prelabel.json` exists now. `checkErrors` may be non-empty:
 *   the human fixes them in `<key>.json`.
 * - `skipped`: the file already existed, so no call was made.
 * - `invalid`: the output was not schema-valid. The raw text went to
 *   `<key>.prelabel.raw.txt`; no `.prelabel.json` was written.
 * - `failed`: no call result (missing video, no remote file, budget refusal, error).
 */
export type PrelabelStatus = 'written' | 'skipped' | 'invalid' | 'failed';

export interface PrelabelOutcome {
  videoKey: string;
  status: PrelabelStatus;
  costUsd: number;
  modelVersion: string | null;
  checkErrors: CheckError[];
  error?: string | undefined;
}

export interface PrelabelDeps {
  ctx: LlmContext;
  store: VideoStore;
  tenantId: string;
  /** `MODEL_GOLD`. */
  model: string;
  prompt: GoldPrompt;
  goldDir: string;
  runId?: string | null | undefined;
  signal?: AbortSignal | undefined;
  now?: (() => Date) | undefined;
  /** Parallel calls. Default 2. */
  concurrency?: number | undefined;
}

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export async function prelabelVideo(
  deps: PrelabelDeps,
  videoKey: string,
): Promise<PrelabelOutcome> {
  const base = { videoKey, costUsd: 0, modelVersion: null, checkErrors: [] };
  try {
    VideoKey.parse(videoKey);
    const out = join(deps.goldDir, prelabelFile(videoKey));
    if (await exists(out)) return { ...base, status: 'skipped' };

    const video = await deps.store.findByExternalKey(deps.tenantId, videoKey);
    if (video === null) throw new Error(`${videoKey} is not ingested; run pnpm ingest first`);
    const req = buildPrelabelRequest(
      deps.model,
      deps.prompt,
      video,
      (deps.now ?? (() => new Date()))(),
    );

    const res = await generate(deps.ctx, req, {
      purpose: 'prelabel',
      tenantId: null,
      promptVersion: deps.prompt.version,
      schemaVersion: SCHEMA_VERSION,
      subjectRef: video.contentSha256,
      ...(deps.runId !== undefined ? { runId: deps.runId } : {}),
      ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
    });

    const parsed = parsePrelabelOutput(res.text, durationSecFromMs(video.durationMs));
    const spent = { costUsd: res.costUsd, modelVersion: res.modelVersion };
    if (!parsed.ok) {
      await mkdir(deps.goldDir, { recursive: true });
      await writeAtomic(join(deps.goldDir, `${videoKey}.prelabel.raw.txt`), res.text);
      return { ...base, ...spent, status: 'invalid', checkErrors: parsed.errors };
    }
    await mkdir(deps.goldDir, { recursive: true });
    await writeAtomic(out, serializeDescription(parsed.description));
    return { ...base, ...spent, status: 'written', checkErrors: parsed.checkErrors };
  } catch (err) {
    return { ...base, status: 'failed', error: errorMessage(err) };
  }
}

/** One failure never aborts the batch. Outcomes follow the order of `keys`. */
export async function prelabelAll(
  deps: PrelabelDeps,
  keys: readonly string[],
): Promise<PrelabelOutcome[]> {
  const limit = pLimit(deps.concurrency ?? 2);
  return Promise.all(keys.map((key) => limit(() => prelabelVideo(deps, key))));
}

export interface PrelabelEstimate {
  videoKey: string;
  inputTokens: number;
  expectedUsd: number;
  upperUsd: number;
}

/** `--dry-run`: free `countTokens` per video, priced at `model`. Skips videos that already have a prelabel. */
export async function estimatePrelabel(
  deps: PrelabelDeps,
  keys: readonly string[],
): Promise<PrelabelEstimate[]> {
  const out: PrelabelEstimate[] = [];
  for (const key of keys) {
    if (await exists(join(deps.goldDir, prelabelFile(key)))) continue;
    const video = await deps.store.findByExternalKey(deps.tenantId, key);
    if (video === null) throw new Error(`${key} is not ingested; run pnpm ingest first`);
    const req = buildPrelabelRequest(
      deps.model,
      deps.prompt,
      video,
      (deps.now ?? (() => new Date()))(),
    );
    const parts = typeof req.contents === 'string' ? [{ text: req.contents }] : req.contents;
    const inputTokens = await countTokens(
      deps.ctx,
      deps.model,
      [{ text: deps.prompt.body }, ...parts],
      {
        subjectRef: video.contentSha256,
        ...(deps.runId !== undefined ? { runId: deps.runId } : {}),
        ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
      },
    );
    out.push({
      videoKey: key,
      inputTokens,
      expectedUsd: estimateCostUsd(
        { inputTokens, outputTokens: PRELABEL_EXPECTED_OUTPUT_TOKENS },
        deps.model,
      ),
      upperUsd: estimateCostUsd(
        { inputTokens, outputTokens: PRELABEL_MAX_OUTPUT_TOKENS },
        deps.model,
      ),
    });
  }
  return out;
}

export function formatPrelabelSummary(outcomes: readonly PrelabelOutcome[]): string {
  const count = (s: PrelabelStatus): number => outcomes.filter((o) => o.status === s).length;
  const cost = outcomes.reduce((sum, o) => sum + o.costUsd, 0);
  return (
    `prelabel: ${count('written')} written, ${count('skipped')} skipped, ` +
    `${count('invalid')} invalid, ${count('failed')} failed, $${cost.toFixed(4)}`
  );
}

// ---------------------------------------------------------------------------
// eval/gold/index.jsonl
// ---------------------------------------------------------------------------

/** `{videoKey, prelabelModel, prelabelPromptVersion, humanVerified, verifiedAt}` (docs/gates/P2.md). */
export const GoldIndexEntry = z
  .strictObject({
    videoKey: VideoKey,
    prelabelModel: z.string().min(1),
    prelabelPromptVersion: z.string().min(1),
    humanVerified: z.boolean(),
    /** ISO-8601 instant. Set exactly when `humanVerified` is true. */
    verifiedAt: z.iso.datetime({ offset: true }).nullable(),
  })
  .refine((e) => e.humanVerified === (e.verifiedAt !== null), {
    error: 'verifiedAt is set exactly when humanVerified is true',
    path: ['verifiedAt'],
  });
export type GoldIndexEntry = z.infer<typeof GoldIndexEntry>;

/** Throws with the 1-based line number of the first bad line. Blank lines are ignored. */
export function parseGoldIndex(text: string): GoldIndexEntry[] {
  const entries: GoldIndexEntry[] = [];
  for (const [i, line] of text.split(/\r?\n/).entries()) {
    if (line.trim() === '') continue;
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch (err) {
      throw new Error(`${GOLD_INDEX_FILE}:${i + 1}: not JSON (${errorMessage(err)})`, {
        cause: err,
      });
    }
    const parsed = GoldIndexEntry.safeParse(json);
    if (!parsed.success) {
      const why = parsed.error.issues.map((x) => `${x.path.join('.')}: ${x.message}`).join('; ');
      throw new Error(`${GOLD_INDEX_FILE}:${i + 1}: ${why}`);
    }
    if (entries.some((e) => e.videoKey === parsed.data.videoKey)) {
      throw new Error(`${GOLD_INDEX_FILE}:${i + 1}: duplicate videoKey ${parsed.data.videoKey}`);
    }
    entries.push(parsed.data);
  }
  return entries;
}

export const serializeGoldIndex = (entries: readonly GoldIndexEntry[]): string =>
  entries.map((e) => JSON.stringify(e)).join('\n') + (entries.length > 0 ? '\n' : '');

async function readIndex(goldDir: string): Promise<GoldIndexEntry[]> {
  const path = join(goldDir, GOLD_INDEX_FILE);
  return (await exists(path)) ? parseGoldIndex(await readFile(path, 'utf8')) : [];
}

/**
 * Add an unverified entry for each newly pre-labelled video. Existing entries
 * (including verified ones) are never changed.
 */
export async function recordPrelabelIndex(
  goldDir: string,
  outcomes: readonly PrelabelOutcome[],
  model: string,
  promptVersion: string,
): Promise<GoldIndexEntry[]> {
  const entries = await readIndex(goldDir);
  for (const o of outcomes) {
    if (o.status !== 'written' || entries.some((e) => e.videoKey === o.videoKey)) continue;
    entries.push({
      videoKey: o.videoKey,
      prelabelModel: model,
      prelabelPromptVersion: promptVersion,
      humanVerified: false,
      verifiedAt: null,
    });
  }
  await mkdir(goldDir, { recursive: true });
  await writeAtomic(join(goldDir, GOLD_INDEX_FILE), serializeGoldIndex(entries));
  return entries;
}

// ---------------------------------------------------------------------------
// Validate (pnpm eval:gold --validate)
// ---------------------------------------------------------------------------

export interface GoldTextCheck {
  description: VideoDescription | null;
  errors: string[];
  warnings: string[];
}

const describeError = (e: CheckError): string =>
  `${e.code}${e.path === '' ? '' : ` ${e.path}`}: ${e.message}`;

/**
 * A gold file must parse as v1 and pass `semanticChecks(d, d.durationSec)`.
 * With the prelabel text it also catches an edited `durationSec` (error) and a
 * file identical to the prelabel (warning: was it reviewed?).
 */
export function validateGoldText(text: string, prelabelText: string | null): GoldTextCheck {
  const errors: string[] = [];
  const warnings: string[] = [];
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return { description: null, errors: [`not JSON: ${errorMessage(err)}`], warnings };
  }
  const parsed = VideoDescription.safeParse(raw);
  if (!parsed.success) {
    return {
      description: null,
      errors: schemaCheckErrors(parsed.error).map(describeError),
      warnings,
    };
  }
  const d = parsed.data;
  errors.push(...semanticChecks(d, d.durationSec).map(describeError));

  if (prelabelText !== null) {
    let prelabelRaw: unknown;
    try {
      prelabelRaw = JSON.parse(prelabelText);
    } catch {
      prelabelRaw = undefined;
    }
    const pre = VideoDescription.safeParse(prelabelRaw);
    if (pre.success) {
      if (pre.data.durationSec !== d.durationSec) {
        errors.push(
          `durationSec is ${d.durationSec} but the prelabel has ${pre.data.durationSec}; the human must not edit it`,
        );
      }
      if (JSON.stringify(pre.data) === JSON.stringify(d)) {
        warnings.push('identical to the prelabel; confirm every field was reviewed');
      }
    }
  }
  return { description: d, errors, warnings };
}

/**
 * - `verified`: valid file, and the index marks it human-verified. Only these count.
 * - `unverified`: valid file, but not marked verified in the index.
 * - `pending`: no gold file yet (and none claimed in the index).
 * - `invalid`: the file or the index entry is wrong.
 */
export type GoldFileStatus = 'verified' | 'unverified' | 'pending' | 'invalid';

export interface GoldFileReport {
  videoKey: string;
  status: GoldFileStatus;
  errors: string[];
  warnings: string[];
}

export interface GoldValidation {
  files: GoldFileReport[];
  /** Errors not tied to one video, for example a bad index file. */
  errors: string[];
  /** No `invalid` file and no index error. */
  ok: boolean;
  /** `ok`, and every key is `verified`. */
  complete: boolean;
}

export async function validateGoldDir(
  goldDir: string,
  keys: readonly string[] = GOLD_VIDEO_KEYS,
): Promise<GoldValidation> {
  const errors: string[] = [];
  let index: GoldIndexEntry[] = [];
  try {
    index = await readIndex(goldDir);
  } catch (err) {
    errors.push(errorMessage(err));
  }
  for (const e of index) {
    if (!keys.includes(e.videoKey))
      errors.push(`${GOLD_INDEX_FILE}: unknown videoKey ${e.videoKey}`);
  }

  const files: GoldFileReport[] = [];
  for (const key of keys) {
    const entry = index.find((e) => e.videoKey === key);
    const path = join(goldDir, goldFile(key));
    if (!(await exists(path))) {
      files.push(
        entry?.humanVerified === true
          ? {
              videoKey: key,
              status: 'invalid',
              errors: [`${goldFile(key)} is missing but ${GOLD_INDEX_FILE} marks it verified`],
              warnings: [],
            }
          : { videoKey: key, status: 'pending', errors: [], warnings: [] },
      );
      continue;
    }
    const prelabelPath = join(goldDir, prelabelFile(key));
    const prelabelText = (await exists(prelabelPath)) ? await readFile(prelabelPath, 'utf8') : null;
    const check = validateGoldText(await readFile(path, 'utf8'), prelabelText);
    const warnings = [...check.warnings];
    if (entry === undefined) warnings.push(`no entry in ${GOLD_INDEX_FILE}`);
    const status: GoldFileStatus =
      check.errors.length > 0
        ? 'invalid'
        : entry?.humanVerified === true
          ? 'verified'
          : 'unverified';
    files.push({ videoKey: key, status, errors: check.errors, warnings });
  }
  const ok = errors.length === 0 && files.every((f) => f.status !== 'invalid');
  return { files, errors, ok, complete: ok && files.every((f) => f.status === 'verified') };
}

// ---------------------------------------------------------------------------
// Metrics (pure)
// ---------------------------------------------------------------------------

export interface GoldPair {
  videoKey: string;
  gold: VideoDescription;
  /** null = the candidate has no description for this video: everything counts as missed. */
  candidate: VideoDescription | null;
}

export interface UnmatchedComplaint {
  videoKey: string;
  aspect: Remark['aspect'];
  startSec: number;
  text: string;
}

export interface VideoGoldMetrics {
  videoKey: string;
  aspectTotal: number;
  aspectCorrect: number;
  /** null when gold has no aspect entries. */
  aspectPolarityAccuracy: number | null;
  candidateAspects: number;
  /** Candidate aspect entries whose aspect is also in gold. */
  candidateAspectsInGold: number;
  /** For information. null when the candidate has no aspect entries. */
  aspectPrecision: number | null;
  complaintTotal: number;
  complaintMatched: number;
  /** null when gold has no complaints. */
  complaintRecall: number | null;
  unmatchedComplaints: UnmatchedComplaint[];
}

export interface GoldMetrics {
  /** Micro-averaged over every gold (video, aspect). null when there are none. */
  aspectPolarityAccuracy: number | null;
  /** Micro-averaged. For information. */
  aspectPrecision: number | null;
  /** Micro-averaged over every gold complaint. null when there are none. */
  complaintRecall: number | null;
  perVideo: VideoGoldMetrics[];
  unmatchedComplaints: UnmatchedComplaint[];
}

const ratio = (num: number, den: number): number | null => (den === 0 ? null : num / den);

/**
 * One-to-one complaint matching. A pair is eligible when the aspects are equal
 * and `|Δ startSec| ≤ windowSec`. Eligible pairs are taken greedily by smallest
 * Δ (ties: lower gold index, then lower candidate index). Returns
 * `[goldIndex, candidateIndex]` pairs ordered by gold index.
 */
export function matchComplaints(
  gold: readonly Remark[],
  candidate: readonly Remark[],
  windowSec: number = COMPLAINT_MATCH_WINDOW_SEC,
): Array<[number, number]> {
  const pairs: Array<{ g: number; c: number; delta: number }> = [];
  for (const [g, gc] of gold.entries()) {
    for (const [c, cc] of candidate.entries()) {
      const delta = Math.abs(gc.startSec - cc.startSec);
      if (gc.aspect === cc.aspect && delta <= windowSec) pairs.push({ g, c, delta });
    }
  }
  pairs.sort((a, b) => a.delta - b.delta || a.g - b.g || a.c - b.c);
  const usedGold = new Set<number>();
  const usedCandidate = new Set<number>();
  const matched: Array<[number, number]> = [];
  for (const { g, c } of pairs) {
    if (usedGold.has(g) || usedCandidate.has(c)) continue;
    usedGold.add(g);
    usedCandidate.add(c);
    matched.push([g, c]);
  }
  return matched.sort((a, b) => a[0] - b[0]);
}

/** Metrics for one video. A candidate with a repeated aspect is read at its first entry. */
export function goldMetricsForVideo(pair: GoldPair): VideoGoldMetrics {
  const { videoKey, gold, candidate } = pair;
  const candidateAspects = candidate?.aspectSentiments ?? [];

  let aspectCorrect = 0;
  for (const g of gold.aspectSentiments) {
    const c = candidateAspects.find((x) => x.aspect === g.aspect);
    if (c?.polarity === g.polarity) aspectCorrect += 1;
  }
  const goldAspects = new Set(gold.aspectSentiments.map((g) => g.aspect));
  const candidateAspectsInGold = candidateAspects.filter((c) => goldAspects.has(c.aspect)).length;

  const matched = matchComplaints(gold.complaints, candidate?.complaints ?? []);
  const matchedGold = new Set(matched.map(([g]) => g));
  const unmatchedComplaints = gold.complaints.flatMap((g, i) =>
    matchedGold.has(i) ? [] : [{ videoKey, aspect: g.aspect, startSec: g.startSec, text: g.text }],
  );

  return {
    videoKey,
    aspectTotal: gold.aspectSentiments.length,
    aspectCorrect,
    aspectPolarityAccuracy: ratio(aspectCorrect, gold.aspectSentiments.length),
    candidateAspects: candidateAspects.length,
    candidateAspectsInGold,
    aspectPrecision: ratio(candidateAspectsInGold, candidateAspects.length),
    complaintTotal: gold.complaints.length,
    complaintMatched: matched.length,
    complaintRecall: ratio(matched.length, gold.complaints.length),
    unmatchedComplaints,
  };
}

/**
 * Aspect-polarity accuracy, complaint recall and aspect precision vs gold,
 * micro-averaged over the pairs (docs/gates/P2.md, T3). A gold aspect missing
 * from the candidate counts as wrong. Throws on a duplicate `videoKey`.
 */
export function compareToGold(pairs: readonly GoldPair[]): GoldMetrics {
  const keys = pairs.map((p) => p.videoKey);
  if (new Set(keys).size !== keys.length) throw new Error('compareToGold: duplicate videoKey');
  const perVideo = pairs.map(goldMetricsForVideo);
  const sum = (pick: (v: VideoGoldMetrics) => number): number =>
    perVideo.reduce((total, v) => total + pick(v), 0);
  return {
    aspectPolarityAccuracy: ratio(
      sum((v) => v.aspectCorrect),
      sum((v) => v.aspectTotal),
    ),
    aspectPrecision: ratio(
      sum((v) => v.candidateAspectsInGold),
      sum((v) => v.candidateAspects),
    ),
    complaintRecall: ratio(
      sum((v) => v.complaintMatched),
      sum((v) => v.complaintTotal),
    ),
    perVideo,
    unmatchedComplaints: perVideo.flatMap((v) => v.unmatchedComplaints),
  };
}

/** Both gate metrics at or above their thresholds (false when either is undefined). */
export function meetsGoldThresholds(m: GoldMetrics): boolean {
  return (
    m.aspectPolarityAccuracy !== null &&
    m.complaintRecall !== null &&
    m.aspectPolarityAccuracy >= GOLD_THRESHOLDS.aspectPolarityAccuracy &&
    m.complaintRecall >= GOLD_THRESHOLDS.complaintRecall
  );
}
