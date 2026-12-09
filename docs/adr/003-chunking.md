# ADR-003: Chunking strategy

- **Status:** Proposed. The P5 grid decides it, and it is accepted at the P5 gate.
- **Deciders:** architect, from db-retrieval and eval results

## Context

- **Source text:** we index the structured VideoDescription (ADR-002), not raw transcripts.
- **Unit of retrieval:** results collapse to one row per video, and that row keeps the best chunk's `start_sec` for the `[videoId@mm:ss]` citation.
- **Strategies to compare** (CLAUDE.md §5.3): `doc`, `field` and `segment`. Each one trades recall on narrow facts against noise and chunk count.

## Decision (proposed)

1. **Build all three in P3/P4** behind a single `Chunker` interface: `(desc, video) => ChunkInput[]`. The output must be deterministic and is covered by snapshot tests.
2. **Header:** `"{brand} | {primary product name} | {field}"`.
   - If there is no product, use `"- | - | {field}"`.
   - The FTS `tsv` weights the header A and the content B.
   - The embedding input is `header + "\n\n" + content` with RETRIEVAL_DOCUMENT and 768-d, L2-normalized.
   - Each row is tagged `embedding_model = "<model>@768"`.
3. **`doc`:** one chunk per video.
   - Contents: title, oneLiner, summary, verdict, products, `aspect:polarity` list, and top complaints and praises.
   - `start_sec = 0`.
4. **`field`:** up to 7 chunks per video: summary, complaints, praises, aspects, products, onScreen and highlights.
   - Multi-item fields render one line per item, as `[mm:ss] aspect: text`, so the answerer can cite the exact line.
   - `start_sec` is the earliest timestamp in the chunk.
5. **`segment`:** one chunk per segment.
   - Contents: the segment description, plus any complaints, praises, highlights and on-screen text whose `startSec` falls in `[start, end)`.
   - `start_sec`/`end_sec` come from the segment.
6. **`field+segment`:** query both strategies' rows, run RRF over the combined list, then collapse per video.
7. **Selection rule:**
   - Pick the config with the highest dev nDCG@10 (ADR-004).
   - If the top configs are within 0.01, prefer fewer chunks per video.
   - The P5 latency limits are hard constraints.
   - Confirm the choice on holdout once, at the P5 gate.

## Results (filled in at P5; dev set unless marked)

| Strategy | Mode | ef_search | nDCG@10 | recall@10 | MRR@10 | p95 DB ms | p95 incl. embed ms | chunks/video | eval run |
|---|---|---|---|---|---|---|---|---|---|
| doc | vector | 100 | – | – | – | – | – | – | – |
| doc | fts | – | – | – | – | – | – | – | – |
| doc | hybrid | 100 | – | – | – | – | – | – | – |
| field | vector | 100 | – | – | – | – | – | – | – |
| field | fts | – | – | – | – | – | – | – | – |
| field | hybrid | 100 | – | – | – | – | – | – | – |
| segment | vector | 100 | – | – | – | – | – | – | – |
| segment | fts | – | – | – | – | – | – | – | – |
| segment | hybrid | 100 | – | – | – | – | – | – | – |
| field+segment | vector | 100 | – | – | – | – | – | – | – |
| field+segment | fts | – | – | – | – | – | – | – | – |
| field+segment | hybrid | 100 | – | – | – | – | – | – | – |
| **best** (ef 40/100/200 sweep) | – | – | – | – | – | – | – | – | – |
| **best, holdout** | – | – | – | – | – | – | – | – | – |

Hybrid vs best single mode: Δ nDCG@10 = – (the gate needs ≥ +0.02, or an explanation here).

## Consequences

- **Cost:** with about 30 videos × ≤ 30 chunks across three strategies, embedding cost is negligible, and the embedding cache makes re-runs free.
- **Indexes:** one partial HNSW index per (strategy, embedding_model). Unused strategies can be dropped after P5 with a new migration.
- **Line-level citations** in `field` chunks rely on the answerer quoting the line's own timestamp. That weakness shows up in citation precision (P6).

## Alternatives

- **Fixed-size token windows over transcripts.** Rejected: we store no transcript, and the description is already structured.
- **Late chunking or multi-vector (ColBERT-style).** Out of scope for the MVP. Revisit only if P5 misses its gate.
- **One chunk per complaint or praise.** Deferred: it is a variant of `field` to try if aspect recall falls below 0.90 in P6.
