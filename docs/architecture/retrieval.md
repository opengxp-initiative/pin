# Retained-source retrieval

Pin retrieves from the chunks a run has retained. Two callers share one class, `apps/server/src/source-index.ts`:

- the model's `source_search` broker tool (at most 6 results), bound to the run's `sourceSnapshot` digests;
- `POST /api/v1/runs/:id/search` (at most 20 results).

Authority checks and snapshot binding stay in the callers. The index only ranks what they pass in.

## Behaviour

- The index is built per call from the run's retained chunks; the corpora are small, so there is no persisted index to invalidate or secure.
- Scoring is BM25-style full text through MiniSearch with `fuzzy: 0.2`, `prefix: true` and OR between terms. A simple English stopword list is dropped at index and query time, so "line clearance procedure steps" still finds the chunk that holds "line clearance procedure".
- Each hit carries `score`, the matched index `terms`, the chunk `offset` and the stable citation `pin-source:<id>#chunk=<chunkId>&sha256=<digest>`.
- Order is deterministic: score (rounded to 6 places), then source id, then chunk offset.

## Why MiniSearch rather than Fuse.js

Fuse.js is fuzzy string matching tuned for short fields such as names or titles. It scores a pattern against a whole field and has no notion of term frequency or document length, so a long 1,500-character chunk scores poorly and multi-term questions behave unpredictably. This workload is ranked multi-term retrieval over long chunks, which needs an inverted index with term-frequency and length-aware scoring. MiniSearch provides BM25 ranking, prefix and fuzzy term matching and OR/AND combination in one small dependency with no native code.

## Limits

This is lexical retrieval. It does not understand synonyms or paraphrase. pgvector or another semantic search remains future work and would be added behind the same class, with the same snapshot binding and citation format.
