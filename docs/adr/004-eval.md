# ADR-004: Evaluation methodology

- **Status:** Accepted (2026-12-09). The harness is built in P3; the methodology applies from P2 (gold).
  - §1, §6, §7 and §8 were amended on 2026-12-09 by ADR-005: the models, pre-label cost, gold labeller and judge cap.
- **Deciders:** architect, eval

## Context

- Every retrieval decision is made on eval (rules 1, 6 and 7).
- The corpus is small: about 30 videos and 60 queries. That makes the metrics noisy.
- The descriptions are written by Gemini. Labels must therefore not be derived from those same descriptions, or the eval becomes circular.

## Decision

1. **Files are the source of truth.** Only the eval agent and the human edit them.
   - `eval/queries/queries.jsonl`: `{id, text, intent, split: dev|holdout, notes}`
   - `eval/qrels/qrels.jsonl`: `{queryId, videoKey, grade 0-3, labeler: prelabel|human, verified}`
   - `eval/gold/<videoKey>.json`: VideoDescription v1 for 5 videos. `MODEL_GOLD` (Carbon) pre-labels them, never the describe model, and the human corrects every field (ADR-005 §5).
   - `eval/reports/<runId>.md`
   - `eval/accepted.json`: the last accepted run per set
   - `pnpm eval:load` mirrors the JSONL into the DB. If the two disagree, the JSONL wins.
2. **Stable IDs.** qrels refer to `videoKey`, the manifest key (for example the YouTube ID), which is stored as `videos.external_key`. They never use DB UUIDs.
3. **Split.** Stratify each intent about 2:1, for 40 dev and 20 holdout:

   | Intent | Dev | Holdout |
   |---|---|---|
   | Aspect | 10 | 5 |
   | Brand | 7 | 3 |
   | Paraphrase | 10 | 5 |
   | Comparative | 5 | 3 |
   | Negation | 4 | 2 |
   | Visual | 4 | 2 |

4. **Grades.**

   | Grade | Meaning |
   |---|---|
   | 3 | Central answer |
   | 2 | Clearly answers |
   | 1 | Mentions, or tangential |
   | 0 | Not relevant |

   - A video counts as relevant for recall and MRR when its grade is ≥ 2.
   - Unjudged videos count as 0.
   - Every query needs at least one video with grade ≥ 2.
5. **Metrics** are computed at video level, after the collapse, and macro-averaged over queries. They are also reported per intent. All are pure functions, unit-tested against hand-computed cases.
   - recall@10 = |relevant ∩ top10| / |relevant|
   - MRR@10 = 1/rank of the first relevant video, or 0 if none is in the top 10
   - nDCG@10 uses gain 2^g − 1 and discount log2(rank + 1). IDCG is computed over all judged videos for the query.
6. **Pooling.**
   - Pool the union of the top 20 from every strategy × mode run in P4/P5, and later from the P6 agent.
   - **Pre-label per video, not per pair.** `MODEL_JUDGE` watches each video once, at LOW media resolution, and grades every pooled query for that video. That is about 30 calls instead of about 1,500. On `gemini-4-neon` it costs roughly $4 (about $0.13 per video). Use the Batch API (half price) if the dry-run estimate exceeds `BUDGET_RUN_USD`.
   - Pre-labels are written with `verified=false`.
   - A human verifies every grade ≥ 1 and a 20% sample of the 0s.
   - Every run reports judged@10. If a candidate system's judged@10 is below 0.9, re-pool before accepting its numbers.
7. **Judge (P6+).**
   - It uses `prompts/judge.vN.md` and `MODEL_JUDGE`.
   - It extracts atomic claims and labels each one supported or unsupported against the description fields at the cited video and timestamp.
   - Faithfulness = supported / total claims, macro-averaged.
   - Citation precision = supporting citations / all citations.
   - The judge receives only the cited description fields, never whole descriptions. This keeps it at about 4k input tokens per answer (ADR-005).
   - `MODEL_JUDGE` is the same model as `MODEL_AGENT` (`gemini-4-neon`), so the judge is grading its own model's answers. Calibration (§8) is the guard against that.
8. **Calibration.**
   - Take 30 answers, generated with `MODEL_AGENT`. The human labels the judge's own extracted claims and citations.
   - Agreement = the fraction of labels where the judge and the human match. It must be ≥ 0.85. Cohen's κ is reported alongside.
   - If agreement is below 0.85, switch `MODEL_JUDGE` to `gemini-4-carbon` and recalibrate.
   - Judge results are cached by (answer hash, judge prompt version, judge model).
   - Spend is capped at $2.00 per run through the `src/llm` run budget. That covers 40 dev answers at about $1.40 on neon, or about $1.84 on Carbon.
9. **Holdout.**
   - `--set holdout` requires `--gate PN`, and the harness refuses a second holdout run for the same gate.
   - If anyone tunes after seeing holdout, refresh the holdout queries before the next gate.
10. **Run record.** `eval_runs` stores:
    - git sha and dirty flag
    - config JSON: strategy, mode, ef_search, RRF k/depth, reranker, model IDs, prompt versions, embedding_model
    - set
    - metrics
    - p50/p95 latency
    - cost

    Deltas are computed against `eval/accepted.json`. The eval agent updates that file only after the architect signs off a gate.
11. **Regressions.** Escalate to the architect if nDCG@10, recall@10 or MRR drops by more than 0.02, or faithfulness drops by more than 0.03 (§7).
12. **Eval tables are system tables** (no RLS; ADR-002). Retrieval during eval runs inside `withTenant(evalTenant)`.

## Consequences

- **Noise:** with 40 dev queries, one query changes a macro metric by about 0.025.
  - Deltas below 0.02 count as noise.
  - `eval:compare` reports a paired randomization test p-value, for information only.
- **Human time:** verifying qrels takes the human about 2 to 3 hours. This is on the P3 critical path.
- **Judging from descriptions:** the judge checks claims against descriptions, not the video. Errors in the descriptions are measured in P2 (vs gold), not here.

## Alternatives

- **Binary qrels.** Rejected: nDCG needs graded labels.
- **LLM-only qrels without human verification.** Rejected: circular with Gemini descriptions.
- **Pre-labelling from descriptions instead of video.** Rejected for the same reason.
- **Chunk-level relevance.** Rejected: users want videos, and timestamps are judged through citation precision.
