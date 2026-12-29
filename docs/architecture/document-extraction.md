# Document extraction and OCR

Pharma archives are largely scans. Pin therefore has an optional extraction sidecar for PDFs. It is off by default: with `PIN_EXTRACTION_URL` unset, behaviour is the text-layer PDF (`pdf-parse`), DOCX (`mammoth`), Markdown and plain text path, now with page anchors for PDFs.

The server process never parses a PDF or DOCX itself. `pdf-parse` (with `pdfjs-dist`) and `mammoth` run in the **extraction worker** (`apps/extract`), a separate secret-less container; see [Extraction worker](#extraction-worker-invariant-10). TXT and Markdown are decoded as UTF-8 in the server.

Code: `apps/server/src/extractor.ts` (routing), `extract-worker.ts` (worker client and answer schema), `extraction-client.ts` (Docling sidecar client and response parser), `pandoc-client.ts`, `chunker.ts` (deterministic chunks), `apps/extract` (the worker), `deploy/Dockerfile.extract`, `deploy/compose.yml` (`extract` service), `deploy/compose.ocr.yml` (OCR and pandoc sidecars).

## Choice: Docling Serve (CPU image), not an OCRmyPDF sidecar

| Criterion | Docling Serve (`docling-serve-cpu`) | OCRmyPDF + Tesseract (custom wrapper) |
| --- | --- | --- |
| Layout and tables on SOP-like scans | Layout model plus TableFormer; headings, lists and tables come back as structure | Text only; tables flatten into lines, headings are not identified |
| Page and section anchors | `prov.page_no` per item and `section_header` items in reading order; maps directly onto chunk `page` and `section` | Page only (form-feed split of the sidecar text); no sections |
| Licence | Docling and docling-serve are MIT; the default OCR engine (RapidOCR, ONNX) is Apache-2.0; model weights carry their own licences | OCRmyPDF MPL-2.0, Tesseract Apache-2.0, Ghostscript AGPL (a reason to avoid shipping it) |
| Distribution | Separate container pulled from the upstream registry; nothing is linked into the Apache-2.0 core | Same, but Pin would own and patch a custom HTTP wrapper |
| HTTP API | Ships one (`/v1/convert/file`, `/version`, `/health`) | We would write and secure one |
| Image size | Large: 7.16 GB on disk measured (`docling-serve-cpu:latest`, arm64) | Small: a few hundred MB |
| CPU speed | Slower: layout and OCR models, seconds per page (see the measurements below) | Faster: roughly a second per page |
| Offline | Models baked into the image; `HF_HUB_OFFLINE=1` makes any fetch fail | Language packs are apt packages in the image |

Docling is chosen because the product value is citation quality: sections and tables are what a reviewer needs to verify a statement. The price is image size and CPU time. If a deployment cares only about searchable text and wants a small footprint, the OCRmyPDF route stays viable behind the same `PIN_EXTRACTION_URL` seam, but would need an adapter that answers in the Docling response shape; this is not built.

Not verified here: the licence of each baked model weight, GPU use (the CPU image is the only one considered), and table quality on real SOP scans (only a two-page synthetic scan was run).

## Routing

`extractPdf` always asks the extraction worker for the text layer first (`pdf-parse`, per page), then decides:

1. No `PIN_EXTRACTION_URL`: use the text layer. A scan yields no text and is refused with a message that names OCR; nothing is silently half-indexed.
2. The text layer is insufficient (`needsOcr`): the PDF has no pages with text, averages under 40 non-space characters per page, or at least 30% of pages hold fewer than `PIN_OCR_MIN_PAGE_CHARS` (default 20). The PDF goes to the sidecar with OCR on. If the sidecar fails, the upload fails (502, or 504 on timeout). The text is never replaced by an empty or partial extraction.
3. The text layer is fine and `PIN_EXTRACTION_STRUCTURE=1`: the sidecar runs with OCR off to get sections and tables. A failure here falls back to the text layer.
4. Otherwise: the text layer.

## Provenance, anchors and citations

Each retained source carries `extractionInfo`: `engine`, `version` (for Docling, `docling-serve@x+docling@y` from `/version`), `ocrUsed`, `language`, `confidence` (null when the engine reports none, never invented), `lowConfidence` and `pages`. It is also written into the `source.retained` Trail event. The source revision is immutable, so a later change of engine means a new revision, not a rewritten one.

Chunk ids stay `sha256(sourceDigest:offset:text)`, so the same bytes and the same extraction always give the same ids. Chunks of structured extractions add `page` and `section`, and chunks never cross a page. Citations become
`pin-source:<id>#chunk=<chunkId>&sha256=<digest>&page=<n>&section=<encoded>&ocr=1`; older readers that only parse `chunk` and `sha256` keep working. Changing the extractor changes the text and therefore the extraction digest and ids; compare revisions, do not expect ids to match across engines.

OCR is a probabilistic transcription. Every hit from an OCR source carries `caution`: "OCR text, verify against source", or "OCR text with low confidence, verify against source" below `PIN_OCR_MIN_CONFIDENCE` (default 0.8, applied only when the engine reports a score). The source viewer shows the same banner with engine, language and confidence. The caution is a UI and tool-result flag, not an approval: it does not authorise or block anything.

## Extraction worker (invariant 10)

Invariant 10 says untrusted content never runs in a privileged context. The server holds the content KEK, the Trail anchor key, provider credentials and the database role, so the parsers that walk attacker-shaped bytes (pdf.js through `pdf-parse`; `mammoth` with `jszip` and `@xmldom/xmldom`) run in their own container instead. The TypeScript is the same code that used to run in-process (`apps/extract/src/parse.ts`), with unchanged output strings and provenance, so extraction digests, chunk ids and citations stay comparable.

**Interface.** `POST /v1/extract/pdf` and `POST /v1/extract/docx` take the raw bytes with the exact media type (`application/pdf`, `application/vnd.openxmlformats-officedocument.wordprocessingml.document`) and a bearer token, check the magic bytes, and answer JSON. `GET /v1/facts` (token) reports version, limits and an isolation self-report; `GET /health` is unauthenticated and says nothing else. Unknown routes answer 404 only after authentication. Refusals carry a code from a fixed list; the server maps each code to its own message and status and never shows worker-supplied text.

| Refusal | Server status and message |
|---|---|
| `unsupported_type` (media type or magic bytes) | 415, content does not match the PDF or DOCX extension |
| `too_large` (body over 10 MB, zip over the inflation cap) | 413, exceeds the extraction size limits |
| `too_many_pages` | 413, PDF exceeds the page limit |
| `text_too_large` | 400, the existing "No extractable text ... or extraction too large" |
| `unreadable` (damaged, truncated, not a PDF/DOCX) | 422, could not be read |
| `resource_limit` (parse thread out of heap) | 422, needs more memory than allowed |
| `timeout` | 504 |
| `busy` (concurrency and queue full) | 503 |
| anything else, unreachable, bad answer | 502 (504 when the client times out) |

**Authentication.** A per-deployment shared token: the app reads it from `PIN_EXTRACT_TOKEN_FILE` (a mounted secret); the worker is given only its SHA-256 (`PIN_EXTRACT_TOKEN_SHA256`, a plain value) and compares digests in constant time. Reading the worker's environment therefore yields nothing that authenticates anywhere. mTLS was not chosen: no Pin service uses it today, and on a single internal network with the token it would add a CA to operate without closing a further path.

**Limits.** In the worker: body 10 MB (`PIN_EXTRACT_MAX_BYTES`), at most 200 PDF pages (`PIN_EXTRACT_MAX_PAGES`; a longer PDF is refused, not truncated), 200,000 characters of text (`PIN_EXTRACT_MAX_TEXT_CHARS`), a 4 MB answer (`PIN_EXTRACT_MAX_RESPONSE_BYTES`), and for DOCX at most 2,000 zip entries and 64 MB of *actually* inflated data (`PIN_EXTRACT_MAX_INFLATED_BYTES`; every entry is inflated with a hard output cap before mammoth sees it, so headers that understate the size do not help). Each document is parsed in a fresh worker thread with a 256 MB heap (`PIN_EXTRACT_HEAP_MB`) and a 60 s wall clock (`PIN_EXTRACT_PARSE_TIMEOUT_MS`); the thread is terminated on either, the worker keeps serving, and nothing carries over from one document to the next. Two parses run at once, eight wait, the rest get `busy`. pdf.js runs with `isEvalSupported: false` and no system fonts. In the server: `PIN_EXTRACT_TIMEOUT_MS` (90 s), `PIN_EXTRACT_MAX_RESPONSE_BYTES` (4 MB, read with a running cap), JSON content type required, and a strict schema that admits only what the two parsers can produce (exact engine, version and extraction labels, no extra fields, text at most 200,000 characters). A worker that claims to be the OCR engine or adds a field gets 502.

**No fallback.** Without `PIN_EXTRACT_URL` (or with an unreadable token file) PDF and DOCX uploads are refused with 503 and TXT and Markdown keep working. There is no in-process path left to fall back to: `pdf-parse`, `pdfjs-dist` and `mammoth` are dependencies of `@pin/extract` only, the server image does not install that workspace, and `scripts/build-server.mjs` fails if the server bundle imports any of them (also asserted in `tests/extract-isolation.test.ts`).

**Container.** Compose service `extract` and the Helm `extract` Deployment: non-root (`node`, uid 1000), read-only root with a 64 MB `/tmp`, all capabilities dropped, `no-new-privileges`, 1 GB / 1 CPU / 64 PIDs, no volumes, no secrets, no service-account token or service links (Helm), no published port. Its only network is `extract`, marked `internal` and shared with the app alone; in Kubernetes a NetworkPolicy allows ingress from the app on 3200 and no egress at all (not even DNS). The image holds the worker bundle and only the dependency closure of `pdf-parse` and `mammoth` (about 25 packages, 488 MB with the Node base image measured on arm64), nothing of the server.

**Evidence.** Static: `tests/extract-isolation.test.ts` checks the compose service, the Helm templates (and the rendered chart when `helm` is installed), both Dockerfiles and the server bundle. Runtime: `deploy/extract-probe.sh` starts the compose-defined service and runs `node dist/apps/extract/src/main.js --self-check` inside it (uid, read-only root from `/proc/mounts`, files under `/run/secrets` and `/var/run/secrets`, credential-like environment names, a TCP connect to `1.1.1.1:443`); CI runs it on every pull request. The IQ check `IQ-EXTRACT` reads the same self-report through the server. Malformed input: `tests/extract-malformed.test.ts` (truncated PDF, disguised file, zip bombs with honest and lying headers, heap and time limits, a misbehaving worker).

**Residual risk.** A parser exploit now owns a container that holds the documents being parsed at that moment, a token digest, and nothing else; it can answer the server with false text for the documents it sees (the reviewer still checks the retained source, FR-16) or deny service. Both the Docling and pandoc sidecars still receive the raw bytes from the server, and the server still parses their JSON answers in-process (bounded and schema-checked). The worker's self-report is corroboration, not proof: a compromised worker could lie, so the deployment definitions are the control and the probe runs on a fresh container. The Mac preview and local development start the worker as a child process (`deploy/local-extract.ts`) with a clean environment: parsers leave the server process but not the user account, so there is no filesystem or network confinement there.

## OCR and pandoc sidecars (invariant 10)

The sidecar parses untrusted documents, so it is treated as hostile: no secrets (no token, no key mounted), read-only root, a small tmpfs `/tmp` (models are baked under `~/.cache`, so that path must not be a tmpfs), all capabilities dropped, `no-new-privileges`, 256 PIDs, 6 GB RAM and 4 CPUs, remote services disabled, models baked in, `HF_HUB_OFFLINE=1`. `compose.ocr.yml` puts the sidecars on an internal network (`ocr`) shared with the app alone: no published port and no outbound route. (Measured earlier: with the same flags on a plain bridge network a container could open outbound connections, a TCP connect to 1.1.1.1:53 succeeded, which is why the network is internal.) The override has been checked with `docker compose config` only, not yet with the sidecar images running.

The server treats the response as data: the HTTP timeout (`PIN_EXTRACTION_TIMEOUT_MS`, default 120000), the response cap (`PIN_EXTRACTION_MAX_RESPONSE_BYTES`, default 20 MB), the page cap (`PIN_EXTRACTION_MAX_PAGES`, default 200, sent as `page_range`), the 10 MB upload limit and the 200,000 character source limit all apply. The model never calls the sidecar and sidecar text never grants authority.

## Setup

```sh
export PIN_DOCLING_IMAGE=ghcr.io/docling-project/docling-serve-cpu:<reviewed tag>
export PIN_PANDOC_IMAGE=pandoc/minimal:<reviewed tag>  # only for DOCX tracked changes
docker compose -f deploy/compose.yml -f deploy/compose.ocr.yml up -d extraction pandoc app
```

Settings (all on the `app` service): `PIN_EXTRACTION_URL`, `PIN_OCR_LANGS` (comma list, default `en`), `PIN_OCR_ENGINE` (default `auto`, which the measured image resolves to RapidOCR; EasyOCR and Tesseract engines are not baked into that image), `PIN_OCR_FORCE=1` (re-OCR even where a text layer exists, for scans with a bad embedded OCR layer), `PIN_OCR_MIN_CONFIDENCE`, `PIN_OCR_MIN_PAGE_CHARS`, `PIN_EXTRACTION_STRUCTURE`, `PIN_PANDOC_URL`, and the timeout and size settings above.

Sizing: the container needs more than 2 GB of free RAM for one conversion; plan 6 GB and 4 cores. In a 2.8 GB Colima VM shared with other containers it converted a two-page scan once and was then OOM-killed on most further requests. The tmpfs for `/tmp` counts against memory, so keep it small. Run archive uploads one at a time; the server request waits for the sidecar.

Language packs: The upstream image bakes one small RapidOCR detection and recognition model set (PP-OCRv6 small; language coverage beyond English was not checked). Another language needs a derived image that pre-fetches its model at build time (never at runtime, where egress should be blocked); build it from the pinned upstream image and pin the result by digest. `PIN_OCR_LANGS` must only name languages present in the image.

## Measured run (local, Colima 2 CPUs, 2.8 GB)

Image `ghcr.io/docling-project/docling-serve-cpu:latest` resolved to docling-serve 1.36.0, docling 2.132.0 (arm64, 7.16 GB). Started read-only, all capabilities dropped, `HF_HUB_OFFLINE=1`; models loaded from the image with no download. Input: a synthetic two-page scan (raster text only, no text layer), generated by `tests/scanned-pdf-fixture.ts`.

- Text quality: all words recovered exactly; mean OCR score reported 0.993 (`confidence.ocr_score`), layout score 0.70.
- Structure: the numbered headings ("4. Procedure") were classified as list items, so no `section` anchor was produced; Pin keeps the list marker so the clause number survives in the text. Page anchors were correct (1 and 2).
- Timing: about 14 s for the first request including model load, about 4.6 s of processing for two pages afterwards (2 CPUs, no GPU), roughly 2 to 3 s per page.
- Not measured: tables, skewed or noisy real scans, multi-language, large documents.

## DOCX tracked changes (pandoc)

mammoth returns the accepted text of a tracked change and drops deletions without a trace; a reviewer reading "twice" cannot see that "once" was struck. With `PIN_PANDOC_URL` set, DOCX goes to a pandoc server run as a separate container (`pandoc/minimal` 3.11, 190 MB, GPL-2.0-or-later: it is only invoked over HTTP and never linked or bundled into the Apache-2.0 code). Pandoc is called with `--track-changes=all`, and the server rewrites its span markup into readable text, for example `[deletion by QA Reviewer, 2026-09-01T10:00:00Z: once][insertion by QA Reviewer, 2026-09-01T10:00:00Z: twice]`. Provenance records engine `pandoc`, its version and `trackedChanges` (the count). The text becomes Markdown, so DOCX chunk text differs from the mammoth path. If pandoc is unreachable, extraction falls back to mammoth in the extraction worker and the provenance engine says `mammoth`, which tells the reader that tracked changes were flattened. Verified by hand against a DOCX with one deletion and one insertion (pandoc 3.11 server); the unit test uses a fake server. Comments and formatting changes are not extracted.

## Limits

- Scans only: no handwriting guarantee, no signature or stamp reading, no form-field semantics.
- Confidence depends on the sidecar reporting it; when it does not, the flag is OCR-yes/no only.
- Tables are rendered as pipe-separated rows in reading order; merged cells are not reconstructed.
- Markdown and text do not go through OCR; images embedded in DOCX are ignored.
- The page cap truncates long documents without a per-page marker in the retained text beyond `pages` in the provenance.

## Why pgvector and hybrid retrieval are deferred

Retrieval today is lexical BM25 over per-run chunks (`docs/architecture/retrieval.md`). OCR comes first because a scan with no text cannot be retrieved by any method; vectors over unreadable pages add nothing. Embeddings also need an embedding model, a place to run it under the privacy and local-only policies, a persistent index that must obey the same workspace, retention and deletion rules as the sources, and a revalidation story when the extractor changes.

Add pgvector and hybrid retrieval when all of these hold:

1. Real corpora exceed what one run's chunks cover, so retrieval spans many documents per workspace.
2. Measured misses: reviewers repeatedly fail to find passages that exist because wording differs (synonyms, abbreviations, cross-language), and BM25 plus fuzzy and prefix matching cannot be tuned out of it.
3. An embedding model is approved for the data class (local or inside the company boundary) with recorded identity and version.
4. The index is workspace-scoped, covered by retention and legal-hold deletion, and rebuilt when an extraction digest changes.
5. Citations keep the current form: a vector hit resolves to the same chunk id and digest, and hybrid ranking stays deterministic for equal scores.
