# ADR-005: Model: `gemini-4-neon` for describe, agent and judge

- **Status:** Accepted (2026-12-09). It amends ADR-001 Decision 3 and ADR-004 §6–8, and it resets the cost numbers in CLAUDE.md §2, §5.4, §6 (P0, P2, P6) and §8.
  - The ID was **verified on 2026-12-09**: the live `pnpm smoke` found it in `models.list` on `v1beta`, and one generate call cost about $0.0013 and took about 2.2s (ADR-001 Decision 3).
  - `gemini-4-carbon` is not yet verified.
- **Deciders:** the user decided the model and asked for budgets and gates sized to fit it. The decision reached the architect through the lead on 2026-12-09. The architect decided the sizing, the gold labeller, the output budget and the fallbacks.

## Context

- `models.list` for the user's key shows `gemini-4-neon` with `generateContent`, `countTokens` and `batchGenerateContent`. It does **not** support `createCachedContent`, so only implicit caching is available. The ID has no `-preview`, version or date suffix.
- **Prices.** These are paid-tier prices in $/1M tokens, from `aistudio.google.com/docs/pricing`. The lead fetched the page on 2026-12-09 and the architect re-checked it the same day. The page shows no last-updated date.

  | Model | Input (all modalities) | Output (incl. thinking) | Implicit cache | Batch in / out | Notes |
  |---|---|---|---|---|---|
  | `gemini-4-neon` | 3.00 | 15.00 | 0.15 | 1.50 / 7.50 | no free tier |
  | `gemini-4-carbon` | 4.00 | 20.00 | 0.20 | 2.00 / 10.00 | "most capable reasoning" |
  | `gemini-4-hydrogen` | 1.50 | 7.50 | 0.075 | 0.75 / 3.75 | has a free tier, whose data is used to improve Google products; we use paid only |
  | `gemini-4-argon` | (Carbon) | (Carbon) | | | deprecated; from 2026-12-15 it routes to Carbon at Carbon prices |

- **Video tokens.** The media-resolution page (fetched 2026-12-09) says that on Gemini 4 and 3, video is 70 tokens per frame at the default, LOW and MEDIUM settings, and 280 at HIGH. Audio is 25 tokens/s. At the assumed 1 fps, that is about **95 tokens per second of video**. P2's `countTokens` dry run confirms it.
- The old gates were sized for `gemini-3-flash-preview` ($0.50 / $3.00): $0.03 per video and $0.01 per query. Neon costs 6× on input and 5× on output.

## Decision

### 1. Defaults (`src/config.ts`)

- `MODEL_DESCRIBE`, `MODEL_AGENT` and `MODEL_JUDGE` are `gemini-4-neon`. `MODEL_JUDGE` also pre-labels qrels.
- `MODEL_DESCRIBE_FALLBACK` is `gemini-3-flash-preview`.
- `MODEL_REWRITE` is `gemini-3.1-flash-lite`.
- **New key `MODEL_GOLD`, default `gemini-4-carbon`.** It is used only to pre-label the 5 P2 gold descriptions (see 5).
- Never configure `gemini-4-argon`. It is not in `pricing.ts`, so the guard would refuse it anyway.

### 2. Cost math (expected values; P2 and P6 measure the real ones)

**Describe** assumes about 2.5k tokens of prompt and schema, about 95 tokens/s of video, and about 4k output tokens including thinking. **Output is the dominant term:** 4k output tokens cost $0.06.

| Duration | Input tokens | Input $ | Output $ | Total |
|---|---|---|---|---|
| 30s | ~5.4k | 0.016 | 0.060 | ~$0.08 |
| 90s | ~11k | 0.033 | 0.060 | ~$0.09 |
| 240s | ~25k | 0.076 | 0.060 | ~$0.14 |

- The corpus average (mean duration about 120s) is about **$0.10**, plus about 5% for repair calls.
  - The lead's figure of about $0.05 for a 90s video is too low, because the output alone costs $0.06. The 240s figure of about $0.13 agrees with this table.
- A full 30-video run costs about **$3**.
- The worst case is about **$6**: every video 240s, and every call hitting the 8k output cap. `BUDGET_RUN_USD=8` covers that.

**Agent**, per query:

| Case | Input | Output | Cost |
|---|---|---|---|
| Typical: 2 tool calls, 3 turns | ~12k cumulative | ~1.5k | **≈ $0.06** |
| Worst case at budget (new output cap) | 20k | 3k | $0.06 + $0.045 = **$0.105** |

- Implicit cache hits on repeated turn prefixes could bring the typical query to about $0.04, but they are not guaranteed.
- Rewrite and a flash-lite rerank add under $0.002.
- The worst case therefore stays under the $0.12 cap by construction. The average gate is tight on purpose.

**Judge:** 40 dev answers × (about 4k in + 1.5k out) ≈ **$1.40** per run. The same run costs about $1.84 if the judge falls back to Carbon. A holdout run (20 answers) costs about $0.70.

**Eval runs from P6 on:** a full P6 dev run costs about $3.80 (agent $2.40 + judge $1.40). That allows about 4 full runs per $20 day. Iterate with the judge off, and judge only candidate configs.

### 3. Budget and gate changes

| Item | Old | New |
|---|---|---|
| `BUDGET_RUN_USD` | 2 | **8** |
| `BUDGET_DAILY_USD` | 5 | **20** (a describe run, qrel pre-labels (~$4) and gold (~$1) fit in one day) |
| `QUERY_HARD_CAP_USD` | 0.03 | **0.12** |
| P2 average cost per video | ≤ $0.03 | **≤ $0.15** (~50% headroom over the $0.10 expectation) |
| P6 cost per query | avg ≤ $0.01, cap $0.03 | **avg ≤ $0.06, cap $0.12, 0 cap violations** |
| Judge cap per eval run | $0.50 | **$2.00** |
| Agent output budget | none | **≤ 3k tokens per query, incl. thinking** (new, §5.4) |
| P0 total LLM spend | < $0.05 | **< $0.10** |

**Unchanged on purpose:**

- **≤ 20k input tokens per query.** On neon this alone costs $0.06, the whole average budget, so it now bounds cost as well as context. Raising it needs an ADR.
- **P6 latency** (p95 ≤ 6s, first token ≤ 2s, 8s deadline) and **P2 p95 ≤ 60s per video.** There is no real neon latency evidence yet, so they stay as they are and P6/P2 measure them.
  - The one early datapoint is the P0 smoke: a one-word reply with low thinking took about 2.2s wall clock, including connection setup.
  - That suggests a 3–5 turn loop with thinking will miss both P6 targets, first token especially, unless the ladder below is applied.
  - If P6 misses, apply in order:
    1. Use minimal thinking on tool-routing turns.
    2. Run the routing turns on `gemini-3-flash-preview`, and use neon only for the grounded final answer.
    3. Only then, write an ADR with measurements that proposes new targets.
- **Batch threshold:** still more than 100 videos (the path is built in P8). Batch halves neon's price, so a 30-video re-describe would cost about $1.50 instead of $3.

### 4. Guardrails that keep the numbers true

- **Describe**
  - Set `maxOutputTokens` to 8192, including thinking.
  - The dry-run estimate is `countTokens` input plus `maxOutputTokens`, which makes it an upper bound.
  - Never use HIGH media resolution without an ADR. It costs 4× the video tokens: about $0.25 for a 240s video.
- **Repair call**
  - Resend the original request as an identical prefix (video part, prompt, schema), then append only the failed output and the check errors. That way implicit caching can hit.
  - Budget the repair call at full price anyway.
- **Prompt order** everywhere: the stable prefix first (system prompt, then schema or tool declarations), then the video, then variable text.
- **Agent**
  - Pass `maxOutputTokens` on every turn.
  - The guard reserves each turn's worst case against `QUERY_HARD_CAP_USD` before sending it.
- **Judge** input is only the cited description fields (ADR-004 §7), not whole descriptions.

### 5. Label independence

- **Gold pre-labels use Carbon (`MODEL_GOLD`).**
  - P2 grades neon's descriptions against gold. If neon also pre-labelled the gold, that comparison would be circular.
  - Cost: 5 × about $0.18 ≈ $0.90. The human still corrects every field.
- **The judge is neon, and it judges neon answers** (user decision). That carries a self-preference risk.
  - The 30 P3 calibration answers are generated with `MODEL_AGENT`.
  - If judge-human agreement is below 0.85, switch `MODEL_JUDGE` to Carbon and recalibrate. That still fits the $2.00 cap.
- **qrel pre-labels stay on `MODEL_JUDGE`.** They are watched from the video and human-verified (ADR-004 §6).

### 6. Is the premium worth it

- In P2, ingest-describe also describes the 5 gold videos with `MODEL_DESCRIBE_FALLBACK`, for about $0.15. `docs/gates/P2.md` reports the gold metrics for both models side by side.
- If the fallback comes within 0.03 of neon on both aspect-polarity accuracy and complaint recall, the architect reopens this ADR. Neon would then be paying 5× for no measured gain.

## Risks

1. **No explicit caching.** Every pass over a video pays the full video tokens: describe, repair, qrel pre-label and gold. Implicit cache hits are opportunistic. Never budget for them; `llm_calls.cached_tokens` shows the real hit rate.
2. **No release label.** `gemini-4-neon` may be an alias that is silently re-pointed. The describe cache key holds the model ID but not the snapshot, so a corpus could mix snapshots.
   - The ledger stores `model_version`, and every gate lists the distinct values.
   - If the value changes mid-phase, the architect decides whether to bump `promptVersion` and re-describe (dry run first).
3. **Prices can change.** The `gemini-3.6-flash` and `gemini-3.8-flash` prices double on 2027-01-01 (ADR-001), and Argon is being folded into Carbon. The guard is only as right as `src/llm/pricing.ts`.
   - Re-verify prices at every gate and bump `PRICE_VERSION`.
   - A change that moves any gate estimate by more than 20% goes to the architect.
4. **Output-token drift.** Thinking bills as output, and "thinking low" on neon is unmeasured. Record `thinking_tokens` in the P0 smoke and in the P2 dry run.
5. **Self-judging bias.** See 5.
6. **Smoke truncation.** If thinking uses up the smoke's 256-token `maxOutputTokens`, the row has `output_tokens=0` and fails the P0 check. The fix is to raise the limit, not to loosen the check. The 2026-12-09 smoke succeeded, so this applies only if a re-run regresses.
7. **`v1beta` surface.** Neon is reached through the pinned `v1beta` API version, which can change without a deprecation window (ADR-001 Decision 3).

## Fallback plan

- **Describe.** Switch to `MODEL_DESCRIBE_FALLBACK` (about $0.03 for a 240s video) if neon disappears, is re-routed, or is repriced so that the P2 cost gate fails.
  - The switch changes the cache key. It needs a dry run, a re-describe, a P2 gold re-check, a re-embed and a new eval baseline, because accepted runs stop being comparable.
  - The architect makes the call. There is no silent switch.
  - The fallback is itself a preview model. `gemini-3.8-flash` (stable, ADR-001) and `gemini-4-hydrogen` (half neon's price; not yet seen in `models.list`) are the next candidates. Each needs the P2 side-by-side comparison first.
- **Agent.** When a budget or the deadline runs out, fall back to plain hybrid search (§5.4). For latency, use the ladder in 3.
- **Judge.** Carbon, if calibration fails.
- **Bulk work.** Use the Batch API once P8 builds it.

## Alternatives

- **Keep `gemini-3-flash-preview` as the default.** About 5× cheaper, but the user chose neon for quality. It stays as the fallback and the P2 baseline.
- **Carbon for every role.** Costs 33% more than neon. It is used only where independence matters (gold) and as the judge fallback.
- **Neon for gold pre-labels.** Rejected as circular (see 5).
- **Raise the 20k input budget along with the cost cap.** Rejected without P6 evidence.
