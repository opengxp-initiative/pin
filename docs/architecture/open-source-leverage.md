# Open-source leverage: verified decisions per core feature

**Date:** 4 October 2026. **Input:** sections 6 ("Open-source leverage by core feature") and 7 ("Where custom code beats the library") of the internal plan feedback of the same date. **Status:** recommendation for the coordinator to take into `implementation-plan.md`. This document is the verified, decided version of both sections.

**Method.** For each row: the current Pin code was read (paths cited), and every pick was checked on the web on 4 October 2026 against its repository's LICENSE file, its release page or package registry (npm, PyPI, crates.io, Maven Central, Docker Hub) and, for news, a primary source where one exists. **UNVERIFIED** marks anything not confirmed from a primary source. GitHub release pages sometimes rendered 2026 dates with the wrong year; dates were cross-checked against registry metadata where that happened.

**Recommendation vocabulary.** **Adopt now**: worth doing in the next slice. **Adopt when (trigger)**: right choice, but only once the trigger occurs. **Keep ours**: our code stays, with the reason. **Reject**: do not adopt, with the reason.

**Licence rule (unchanged).** Only permissive or weak-copyleft libraries (MIT, BSD, ISC, Apache-2.0, MPL-2.0, LGPL as a separate process) may be linked into the Apache-2.0 core. AGPL, GPL, Elastic License, BSL and "source-available" components may only run as separate processes or services that Pin talks to over a protocol, and each one is a deployment choice the customer can see.

---

## 1. Rethink: the changes that most improve the plan

Ranked by reception value per unit of effort. "Reception" means what a pharma QA, IT-security or supplier-assessment reviewer sees.

| # | Change | Value | Effort | Why now |
|---|---|---|---|---|
| 1 | **Sign webhooks to the Standard Webhooks spec**, implemented directly with `node:crypto`, and prove interoperability by verifying in tests with the reference `standardwebhooks` package (dev dependency only). | Customers' existing receivers (Svix, OpenAI, Anthropic, Supabase and others use the format) work unchanged; one less bespoke protocol to document. | Small: one function in `apps/server/src/webhooks.ts`, header names, `whsec_` secret format, docs. | Today's signature is a Pin-specific hex HMAC over `timestamp.id.body` with `x-pin-*` headers. The spec signs `id.timestamp.body` and base64-encodes with a `v1,` prefix, so this is a breaking change for receivers. Do it before the first external integrator. |
| 2 | **Generate OpenAPI from the zod schemas** (`fastify-type-provider-zod` with `@fastify/swagger`), and generate the SDK *types* with `openapi-typescript`; keep the thin hand-written client layer. | Ends drift between `docs/api/openapi.json` (hand-maintained, 105 paths, 86 schemas, 219 kB) and the route handlers. The spec becomes evidence derived from code, which is what a supplier assessment wants. | Medium, incremental: today routes call `z.object(...).parse(c.body(req))` inside handlers, so each route's schema must move into route options. Do it route group by route group, with oasdiff comparing the generated spec to the current one until they match. | Do not adopt `openapi-fetch`: its maintainers put it into maintenance mode (roadmap of 2025-12-29). Keep the fetch wrapper ours. Pin `fastify-type-provider-zod` exactly and snapshot the generated spec, because its open issues are about nullable types and `components` refs. |
| 3 | **Property tests with fast-check for the authority and budget invariants**, then **Stryker mutation testing** on a small set of core modules, run nightly, not on every PR. | The strongest Computer Software Assurance argument available: it shows the suite actually catches regressions in the controls that matter (invariants 1, 4, 7, 11). | Small for fast-check (MIT, one dependency). Medium for Stryker: there is no `node:test` runner plugin; use `@stryker-mutator/tap-runner` with `--import tsx`, which records coverage per file, or the slow generic command runner. | Pure dev dependencies; nothing ships. |
| 4 | **KEK rotation in our own code** (a rewrap job over `content_keys`, plus an optional KMS adapter behind the existing `KeyProvider` interface). Do not make OpenBao or Tink required. | Turns "manual escrow" into a documented rotation with a Trail event. Rotation is also what makes crypto-shredding final against old backups (see `docs/architecture/content-encryption.md`). | Small to medium: `KeyProvider.id` is already stored with each wrapped key, but no rewrap job exists today. | Tink has no maintained JavaScript implementation (verified below). OpenBao Transit is a good adapter target for customers who already run Vault or OpenBao, not a component to bundle. |
| 5 | **pgaudit in the database image, plus restic for encrypted off-host backups.** | pgaudit answers "what stops the DBA?" from outside the application. restic gives encrypted, deduplicated off-host copies that the runbook already requires but leaves to the customer. | Small: pgaudit is an apt package on the official Debian Postgres image plus `shared_preload_libraries`; `CREATE EXTENSION` goes into a numbered migration. restic is one static binary invoked from `deploy/backup.sh`. | pgaudit belongs to the Trail-anchoring slice. restic pruning must be set to the 30-day retention (`forget --keep-within 30d --prune`), or erased content survives in old snapshots. pgBackRest is a later step (row 17). |
| 6 | **Presidio as an optional, local, server-side NER sidecar** behind the existing `Recognizer` interface; the bundled client screener stays the first line. | Covers free-text names and addresses that pattern screening misses; Presidio now ships German recognisers (tax ID, ID card, passport, health insurance and others). | Medium: a Python service image, a German spaCy model configured explicitly, an adapter, and timeouts that fail closed. | Adopt when the first customer requires NER-grade detection. Make sure it is local-only: it sees raw prompt text. |
| 7 | **Expose Pin's broker as a governed MCP server** (fixed tool list, Pin credentials, per-request authorization). Do not consume arbitrary MCP servers. | "Do you support MCP?" is now a standard procurement question. | Medium: the 2026-07-28 spec is stateless, but HTTP authorization requires Pin to act as an OAuth 2.1 resource server with RFC 9728 metadata and audience checks. | Adopt when an integrator asks. Write the design note now so nobody adds an MCP *client* with discovery. |
| 8 | **Opt-in OpenTelemetry for operational spans only**, as `docs/development/operations-logging.md` already plans. No Langfuse, no `gen_ai.*` content attributes. | Lets IT plug Pin into their existing observability without a second store of prompts. | Small when triggered. | The GenAI semantic conventions are still "Development" status and are being renamed in 2026. The Trail remains the record of inference. |

**Not worth it now:**
- Cedar and OpenFGA: authority stays in tested code (row 13).
- Langfuse and Arize Phoenix: a second prompt store, telemetry on by default, and Phoenix is under the Elastic License.
- LiteLLM as a bundled gateway: a second spend authority and a March 2026 PyPI compromise.
- immudb: BSL 1.1 since 2023, and a second database.
- A bundled Keycloak.
- Temporal.
- Extism: its JS SDK has been stuck at a 2025 release candidate.
- Sphinx-Needs and ReportPortal.
- A Svix server.
- MinIO: archived in 2026.
- LLM Guard: archived in 2026.
- Mastra: dev-only licensed `ee/` code ships in the core package paths.
- promptfoo as a dependency: OpenAI-owned since March 2026, telemetry on by default.

**Two corrections to the feedback document:**
- Section 7 says pg-boss runs its own DDL at startup. That is true by default but avoidable: `migrate: false` and `createSchema: false`, with its SQL emitted by `pg-boss plans` and vendored into our migrations (row 6).
- The "libraries clearly win" list includes **rcodesign**, which has had no release since 2024-11-29, and **@signpdf**, which cannot add RFC 3161 timestamps or long-term validation data. Both are qualified below (rows 14 and 29).

---

## 2. Parallel slices in flight

These slices are being built now. Their direction is the current implementation path; this document only adds verified facts.

| Slice | Where | Direction taken | Facts from this review that affect it |
|---|---|---|---|
| SCIM, logout, cookie sessions | not yet on a branch I could see | Native SCIM; evaluating SCIMMY | `scimmy` 1.3.5 (MIT, released 2025-03-05) works. `scimmy-routers` is **Express-only** (peer dependency express ≥4.18), so it cannot be used with Fastify. Effectively one maintainer. `scim-patch` 0.9.3 (Unlicense, 2026-09-06) is a lighter alternative for RFC 7644 PATCH alone. Keycloak 26.8.0 (2026-10-01) has native inbound SCIM, which is useful as a reference implementation; authentik's SCIM is outbound only. |
| Trail anchoring | `worktree-agent-ade13511…` (`anchor-config.ts`, `tsa.ts`, `trail-chain.ts`) | Ed25519 signer key held outside the database, minimal in-repo RFC 3161 client, CMS verification offline with `openssl ts -verify`, pgaudit | Agrees with section 7. immudb is BSL 1.1, so reject it for the core. Public Rekor publishes metadata by design; self-hosted rekor-tiles v2 runs on a POSIX filesystem but is a second system. If in-process CMS verification is wanted later, `pkijs` 3.4.1 (BSD-3) implements TimeStampReq/Resp. Free TSAs (FreeTSA, DigiCert, Sectigo) are not eIDAS-qualified; D-Trust is qualified but commercial. |
| Use-case test-set runner | not yet on a branch I could see | Inspect AI vs promptfoo vs in-repo | Decide in-repo (row 10). promptfoo is OpenAI-owned since 2026-03-09 and has telemetry on by default. Inspect AI can target Pin's own `/v1/chat/completions` gateway, so an export to Inspect stays inside policy, budget and Trail. |
| In-house fallback loop, Pi threat model | not yet on a branch I could see | Evaluating the Vercel AI SDK | AI SDK `maxRetries` defaults to 2, and plain string model ids route to the Vercel AI Gateway; `@ai-sdk/gateway` is a hard dependency. Pi facts for the threat model: the project is now `earendil-works/pi` (Earendil acquired it in April 2026; secondary sources); 1.0.2 shipped today against Pin's pinned 1.0.0; releases are near-daily; `pi-ai` bundles the OpenAI, Anthropic, Google GenAI and Bedrock SDKs plus `@earendil-works/pi-telemetry`, whose default behaviour is UNVERIFIED. |
| CI and supply chain | `worktree-agent-aee0df9…` (`docs/development/supply-chain.md`, WIP) | CycloneDX npm/cargo plus Trivy, cosign, Renovate, Scorecard, oasdiff, Spectral; actions pinned by SHA | Trivy and its Actions were **compromised on 2026-03-19** (CVE-2026-33634): 76 of 77 `trivy-action` tags, a malicious binary v0.69.4 and Docker Hub images 0.69.5 and 0.69.6. SHA pinning is the right control; also verify the scanner binary and database checksums. **Spectral sends Scarf telemetry by default** (set `SCARF_NO_ANALYTICS=true` and `DO_NOT_TRACK=1`) and is thinly maintained; `vacuum` (MIT Go binary, Spectral-ruleset compatible, no telemetry found) is the cleaner option. Redocly CLI also has telemetry on by default. |
| pino, helmet, Postgres rate limiter | merged (`docs/development/operations-logging.md`) | Keep in-process workers; no pg-boss or Graphile Worker now | The decision stands. Its reason 3 is accurate for Graphile Worker but only partly for pg-boss (row 6). `@fastify/rate-limit` 11.2.0 is pinned, which is exactly the release that fixed the IPv6 bypass GHSA-grpc-p53c-r64v. |
| Data dictionary | merged (`docs/data-dictionary/`, `apps/server/src/record-validation.ts`) | zod 4 schemas, JSON Schema files, validate on write | Row 21: pg_jsonschema is not needed. |
| Docling OCR, pandoc tracked changes | `worktree-agent-a615df2…` (`docs/architecture/document-extraction.md`, WIP) | Docling Serve CPU image as an optional sidecar | Confirmed: docling-serve v1.36.0, MIT, CPU image about 4.4 GB with weights baked in. EasyOCR has not released since September 2024. pandoc 3.12 is GPL-2.0-or-later, so run it as a separate process only; `--track-changes=all` keeps insertions, deletions and comments as spans. |
| Windows client | `worktree-agent-a12d750…` (`docs/development/windows.md`, WIP) | `keyring` crate, Credential Manager | Row 29: rcodesign does not cover Windows. Authenticode signing is a separate decision. |
| Compose bridge, browser container, backups, Helm | merged (`docs/development/deployment-topologies.md`) | systemd timers, `pg_dump`, restore drill | Row 17: add restic now; pgBackRest when triggered. |
| Audit review and signature manifestation (related) | `worktree-agent-a6346d6…` (`docs/architecture/audit-review-and-signatures.md`, WIP) | HTML plus `pdfkit` PDF; PAdES deferred | Row 14: @signpdf supports only PAdES-B-B, with no TSA or LTV support, so the deferral is right. |

---

## 3. Feature by feature

Each row gives what Pin does today, the verified state of each pick, the decision, and the effort and risk. Sources are in the licence table (section 5).

### 3.1 Agent loop and model abstraction: Vercel AI SDK, Mastra

- **Today:** built. The Pi SDK runs behind `packages/runtime-pi`.
  - `engine.ts` uses an in-memory `SessionManager`, Pin's resources and an `AdmittedStream` that admits every attempt.
  - `scripts/patch-pi-dependency.mjs` patches a nested `brace-expansion` in Pi's shrinkwrap at postinstall.
  - Dependency pinned at `@earendil-works/pi-coding-agent` 1.0.0.
- **Vercel AI SDK:** `ai` 7.0.127 (about 2026-10-01), Apache-2.0, ESM.
  - `maxRetries` defaults to 2. That would break invariant 11's one paid attempt per reservation unless set to 0 on every call.
  - A plain string model id resolves to the Vercel AI Gateway, and `@ai-sdk/gateway` is a dependency. Invariant 12 then needs a lint rule or wrapper that forbids string ids.
- **Mastra:** `@mastra/core` 1.74.0, Apache-2.0 since 2025-07-09 (was ELv2).
  - `ee/` paths inside the core package fall under a licence that permits development use only.
  - It depends on `posthog-node`.
- **Decision:**
  - **Keep ours: Pi now; an in-repo loop as the fallback.** Reject Mastra.
  - For the fallback, a direct OpenAI-compatible chat-completions client (fetch plus SSE parsing) is smaller than the AI SDK and covers every route Pin has today: DeepSeek, the DGX endpoint and the test route.
  - **Adopt the AI SDK when** a customer needs a provider without an OpenAI-compatible surface (native Anthropic, Bedrock). Even then, use only provider objects and set `maxRetries: 0`.
- **Agree with section 7.**
- **Risk:** the Pi supplier risk is real but bounded: near-daily releases, a change of ownership, and four bundled provider SDKs. Keep the exact pin and review every upgrade against the threat model.

### 3.2 Outer LLM gateway and hard budget stop: LiteLLM, Bifrost

- **Today:** built. The layered budget ledger lives in `apps/server/src/budget*.ts` (migration 0011). `docs/architecture/budgets.md` maps each layer to a later LiteLLM equivalent.
- **LiteLLM:** v1.104.0 (2026-10-03).
  - MIT, except `enterprise/`.
  - Virtual keys and budgets need Postgres.
  - The proxy runs `prisma migrate deploy` at startup unless `DISABLE_SCHEMA_UPDATE=true`, which conflicts with "runtime never runs DDL".
  - Image about 404 MB.
  - **PyPI 1.82.7 and 1.82.8 were compromised on 2026-03-24.**
- **Bifrost:** v2.2.5 (2026-10-02), Apache-2.0, Go. It has an "Enterprise" tier whose source status is UNVERIFIED.
- **Decision:**
  - **Keep ours.** The ledger is the admission authority.
  - **Adopt when** a customer already runs a gateway. Then Pin points its route at it and treats the gateway's budget as an outer fuse, configured by the customer.
  - Never bundle a gateway. **Agree with section 7.**

### 3.3 Tool protocol: MCP (official TypeScript SDK)

- **Today:** not built. Broker tools are fixed in `apps/server/src/tools.ts` (`source_search`, `fixture_lookup`), with Trail events per attempt and receipt.
- **Verified:**
  - SDK v1 `@modelcontextprotocol/sdk` 1.32.0, and v2 split packages 2.3.0, both released 2026-10-02.
  - Licence: Apache-2.0 for new code; older contributions are still MIT.
  - Spec 2026-07-28 is stateless.
  - A server may return a fixed tool list, which may vary by authorization but not per connection.
  - HTTP authorization makes the server an OAuth 2.1 resource server (RFC 9728 metadata, RFC 8707 audience).
- **Decision:**
  - **Adopt when** an integrator asks: a server facade over the broker, with Pin credentials or delegations as the token and per-request authority checks.
  - **Reject** an MCP client with discovery. It conflicts with "no ambient tool discovery" and invariant 10.
- **Effort:** medium. **Risk:** the SDK's v2 line made breaking changes in 2.3.0, so pin it exactly.

### 3.4 Tamper-evident audit trail: immudb, Rekor, RFC 3161

- **Today:** built hash chain (`pin_append_event`, migration 0002). Evidence checks against a retained checkpoint (`apps/server/src/evidence.ts`). `deploy/backup.sh` writes the chain heads beside each backup. External anchoring is in progress (section 2).
- **immudb:** v1.11.2 (2026-09-03), **BSL 1.1 since 2023-12-20** (from v1.9DOM.2). Each version converts to Apache-2.0 after four years, and the grant excludes "embedded" competitive use.
- **Rekor v2 (rekor-tiles):** v2.3.0 (2026-06-10), Apache-2.0. The public log is public metadata; self-hosting works on a POSIX filesystem.
- **Decision:**
  - **Keep ours:** an Ed25519-signed anchor, RFC 3161 tokens, and object-locked storage the customer provides.
  - **Reject** immudb because of its licence and because it is a second database.
  - **Reject** public Rekor because it leaks activity cadence and digests.
  - A self-hosted Rekor is **adopt when** a customer already runs Sigstore.
- **Agree with section 7.**

### 3.5 Database auditing and tenant defence: pgaudit, row-level security

- **Today:** not built. There is no pgaudit and no RLS. Tenant scope is enforced in `apps/server/src/store.ts` (explicit scope on every call) and by the delete guards.
- **pgaudit:** PostgreSQL licence. 17.1 for PG17 and 18.0 for PG18. It is not in the official image; add `postgresql-17-pgaudit` from PGDG.
- **Decision:**
  - **Adopt now: pgaudit.** Owned by the anchoring slice. `CREATE EXTENSION` goes in a migration, and logs are shipped off-host.
  - **Adopt when: RLS**, once typed tables exist (see `docs/data-dictionary/typed-tables-plan.md`).
  - Policies keyed on `current_setting('pin.workspace')` need `SET LOCAL` inside every transaction. That touches every store call, so do it together with the typed-table migration, not before.

### 3.6 Durable jobs and schedules: Graphile Worker, pg-boss, Temporal

- **Today:** built. In-process workers: `webhooks.ts`, `notifier.ts`, `email-outbox.ts`, `schedule-worker.ts`, `retention-sweep.ts`, `command-gate.ts`. They use advisory locks and claims. The decision to keep them is recorded in `operations-logging.md`.
- **pg-boss** 12.36.0 (2026-10-02), MIT.
  - It **can** run without runtime DDL: `migrate: false` and `createSchema: false`, with SQL from `getConstructionPlans()` and `getMigrationPlans()` or the `pg-boss plans` CLI ("Prints SQL to stdout without touching the database").
  - Residual runtime DDL remains in two places:
    - partitioned queues create and drop tables;
    - the supervisor runs queued "background async migration" index builds. Whether maintenance stays DDL-free when `supervise: true` and that table is empty is UNVERIFIED.
- **Graphile Worker** v0.18.0 (2026-09-08), MIT.
  - It always installs or migrates at start; there is no skip flag.
  - The docs say it "expects to execute as the database owner".
  - Its tables are not a public interface.
- **Temporal** v1.32.0, MIT: a multi-service cluster.
- **Decision:**
  - **Keep ours.**
  - **Adopt pg-boss when** the triggers in `operations-logging.md` hit (many job types with backoff, high fan-out, a separate worker pool). Then:
    - vendor its plan SQL into numbered migrations;
    - run with `migrate: false`, `createSchema: false` and non-partitioned queues only;
    - add a startup assertion that the pg-boss schema version matches the vendored one.
  - **Reject** Graphile Worker: owner-role runtime.
  - **Reject** Temporal.
- **Partly disagree with section 7 and `operations-logging.md` reason 3.** The DDL objection holds for Graphile Worker but not, as stated, for pg-boss.

### 3.7 Document extraction and OCR: Docling, pandoc

- **Today:** built for text formats. The extraction worker (`apps/extract`, a separate secret-less container since November 2026) uses `pdf-parse` 2.4.5 (bundling `pdfjs-dist` 5.4.296) and `mammoth` 1.13.0; the server no longer imports them. OCR is in progress (section 2).
- **Docling:** v2.133.0 (2026-10-03), MIT, LF AI & Data. docling-serve v1.36.0 (MIT); its CPU image is about 4.4 GB. Model weights carry their own licences (CDLA-Permissive-2.0, Apache-2.0).
- **pandoc:** 3.12 (2026-09-29), GPL-2.0-or-later.
- **Decision:**
  - **Adopt now:** Docling as an optional sidecar, as the slice does.
  - **Adopt now:** pandoc as a separate process for DOCX tracked changes. GPL means it must never be linked, and it must be listed in the SBOM as a separately distributed component.
- **Risk:**
  - Image size, and per-page CPU time.
  - Mammoth had CVE-2025-11849 (fixed in 1.11.0, so Pin's 1.13.0 is not affected).
  - Mammoth's output is unsanitised. Keep rendering it as untrusted (invariant 10).

### 3.8 Retrieval: pgvector, pgvectorscale, ParadeDB pg_search

- **Today:** built lexical retrieval. MiniSearch BM25 with prefix and fuzzy matching, bound to snapshots (`apps/server/src/search.ts`, `source-index.ts`, `docs/architecture/retrieval.md`).
- **Verified:**

  | Extension | Version | Licence |
  |---|---|---|
  | pgvector | 0.8.7 (2026-10-01) | PostgreSQL |
  | pgvectorscale | 0.9.1 | PostgreSQL |
  | ParadeDB pg_search | v0.26.0 | **AGPL-3.0**; historically shipped opt-out telemetry, current default UNVERIFIED |
  | VectorChord | — | AGPLv3 or ELv2 |
  | Timescale `pg_textsearch` | v1.5.1 (2026-10-02) | PostgreSQL; BM25 in Postgres, GA |

- **Decision:**
  - **Adopt pgvector when** an approved local embedding route exists and a corpus outgrows lexical search. Embeddings are inference: they need registry, budget and screening (invariants 2, 11, 14).
  - **Reject pg_search.** Prefer `pg_textsearch` if BM25 moves into Postgres, because its licence is permissive.
  - MiniSearch stays until a corpus no longer fits in memory.

### 3.9 Privacy screening and guardrails: Presidio, LLM Guard, NeMo Guardrails

- **Today:** built. `packages/privacy` is pure TypeScript with no dependencies. Recognisers cover German, financial, contact, pharma and glossary terms. It runs in the client and on the server (`apps/server/src/privacy-enforce.ts`).
- **Presidio:** analyzer 2.2.364 (2026-07-22), MIT, Python. Built-in German recognisers.
- **LLM Guard:** **archived 2026-07-09.** Protect AI was acquired by Palo Alto Networks.
- **NeMo Guardrails:** 0.24.1, Apache-2.0, Python. 0.24.0 had breaking changes.
- **Decision:**
  - **Keep ours** in the client.
  - **Adopt Presidio when** NER-grade detection is required. Run it as a local sidecar only and fail closed on timeout.
  - **Reject** LLM Guard because it is archived.
  - **Reject** NeMo Guardrails: a second policy engine.
- **Agree with section 7.**

### 3.10 Evaluation and model change control: Inspect AI, promptfoo

- **Today:**
  - Partly built: frozen test sets with a digest and a Trail event (`apps/server/src/governance.ts`, `/api/v1/testsets`, `/api/v1/evaluations`).
  - Not built: no runner; model-revision approval is not yet gated on re-run results. The runner slice is in progress.
- **Inspect AI:** 0.3.276 (2026-10-02), MIT, Python, from UK AISI. It can target any OpenAI-compatible base URL, including Pin's gateway.
- **promptfoo:** 0.123.1, MIT.
  - **Acquired by OpenAI (announced 2026-03-09).**
  - Telemetry and update checks are on by default.
  - Red-team generation calls its API by default.
- **Decision:**
  - **Keep ours:** an in-repo TypeScript runner against Pin's own API, so runs pass through policy, budget, screening and the Trail and results bind to config.
  - **Adopt when** QA asks: export to Inspect's log format, or let QA point Inspect at Pin's `/v1` gateway.
  - **Reject** promptfoo as a dependency.
- **Agree with section 7.**

### 3.11 LLM tracing: Langfuse, OpenTelemetry, Arize Phoenix

- **Today:** built in part. The Trail records attempts. pino logs with redaction (`apps/server/src/logging.ts`). OpenTelemetry is deliberately deferred (`operations-logging.md`).
- **Langfuse:** v4.50.0, MIT except its `ee/` folders.
  - Self-hosting needs about six containers: web, worker, Postgres, ClickHouse, Redis and S3.
  - **Telemetry goes to PostHog by default.**
  - **Acquired by ClickHouse (2026-01-16).**
- **OpenTelemetry JS:** `sdk-node` 0.222.0, core 2.11.0, Apache-2.0. The GenAI conventions are still "Development".
- **Phoenix:** **Elastic License 2.0.**
- **Decision:**
  - **Reject** Langfuse and Phoenix.
  - **Adopt OpenTelemetry when** a customer asks, following the plan in `operations-logging.md`: content-free spans only.
- **Agree with section 7.**

### 3.12 Identity broker, SAML, SCIM, passkeys: Keycloak, authentik, SCIMMY, SimpleWebAuthn

- **Today:**
  - Built: OIDC with PKCE through `openid-client` (`oidc-*.ts`), and step-up.
  - Not built: SCIM, logout, cookie sessions, passkeys. The web token sits in `sessionStorage` (`apps/web/src/App.tsx`), and sessions last 12 hours (`apps/server/src/auth.ts`).
- **Keycloak:** 26.8.0 (2026-10-01), Apache-2.0, image about 253 MB. **Native inbound SCIM is GA as of 26.8.**
- **authentik:** 2026.8.3, MIT core plus an enterprise directory. SCIM is outbound only. The update check is on by default.
- **SCIMMY:** covered in section 2.
- **SimpleWebAuthn:** `@simplewebauthn/server` 14.0.3 (2026-09-25), MIT, single maintainer.
- **Decision:**
  - **Keep ours:** native SCIM. SCIMMY core is acceptable if the slice wants it; its routers are not usable with Fastify.
  - **Reject** a bundled Keycloak or authentik. Keycloak is a CI test IdP only.
  - **Adopt SimpleWebAuthn when** passkeys are scheduled.
- **Agree with section 7.**

### 3.13 Authorization policy: Cedar, OpenFGA

- **Today:** built. Explicit checks in code: `access.ts`, `auth.ts` scopes, `duties.ts`, `admin-guard.ts`, purposes in `packages/core/lib/purposes.ts`.
- **Cedar:** `@cedar-policy/cedar-wasm` 4.13.0, Apache-2.0, no npm dependencies, CNCF Sandbox.
- **OpenFGA:** v1.21.0, Apache-2.0, Go service, CNCF Incubating.
- **Decision:**
  - **Keep ours.**
  - **Adopt Cedar when** customers author their own rules. It runs in-process with no service.
  - **Reject** OpenFGA unless relationships outgrow workspace, team and delegation.
- **Agree with section 7.**

### 3.14 Electronic signatures and PDF evidence: @signpdf, EU DSS

- **Today:**
  - Built: decisions with meaning, reason and fresh authentication; JSON evidence (`evidence.ts`).
  - In progress: HTML and `pdfkit` rendering in the audit-review slice.
- **@signpdf:** 3.3.0 (2025-12-29), MIT. Detached PKCS#7 with a CAdES SubFilter, which is PAdES-B-B only. **No RFC 3161 timestamp, no DSS/LTV.**
- **EU DSS:** 6.5 (2026-08-28), LGPL-2.1, Java. Covers all PAdES levels.
- **Decision:**
  - **Adopt @signpdf when** the owner decides who issues the signing key. B-B only is enough for "sealed by this Pin instance".
  - **Adopt EU DSS when** a customer needs B-T, B-LT or qualified signatures. Run it as a separate Java service.
  - pdf-lib, the usual companion, is unmaintained (last release 2021). Use `@cantoo/pdf-lib` or stay with `pdfkit`.
- **Partly disagree with section 7:** @signpdf alone does not "clearly win" for timestamped archival signatures.

### 3.15 Secrets and key management: OpenBao, SOPS with age

- **Today:**
  - Built: file secrets and a file KEK (`packages/content-crypto`), escrowed by `deploy/escrow-kek.sh`.
  - Not built: rotation.
- **OpenBao:** v2.7.1 (2026-10-01), MPL-2.0, OpenSSF sandbox, image about 76 MB. Has a Transit engine.
- **SOPS:** v3.13.3, MPL-2.0, CNCF Sandbox. **age:** v1.3.2, BSD-3.
- **Decision:**
  - **Keep ours,** and add the rewrap job (Rethink 4).
  - **Adopt an OpenBao or Vault Transit adapter when** a customer runs one. It speaks HTTP, so nothing is linked.
  - **Adopt SOPS with age now for the private deployment's own secrets, if the owner wants secrets in git.** Otherwise skip; this is operator tooling, not product.
- **Agree with section 7.**

### 3.16 Content encryption library: Tink

- **Today:** built. Node AES-256-GCM with per-conversation keys and an LRU/TTL cache that zeroes keys on eviction (`packages/content-crypto`).
- **Verified:**
  - `github.com/tink-crypto/tink` was **archived on 2024-04-17**, and its README called JS/TS "alpha … only for testing".
  - There is no tink-js or tink-typescript repository.
  - Maintained implementations: Java, C++, Go, Python and Objective-C.
- **Decision:** **Reject.** The claim in section 7 is correct.

### 3.17 Backups and artefact storage: pgBackRest, restic, SeaweedFS, Garage, MinIO

- **Today:** built. `deploy/backup.sh` writes `pg_dump -Fc`, an artefact tarball and the chain heads. systemd timers run a daily backup and a weekly restore drill (`deploy/restore-check.sh`), with 30-day pruning.
- **pgBackRest:** 2.59.3 (released today), MIT.
  - **Announced unmaintained on 2026-04-27.** Rescued by an industry coalition on 2026-05-18; 2.59.0 shipped in July.
  - 2.59.3 fixes weak encryption subkeys.
  - The bus factor is still about one release manager.
- **restic:** v0.19.1 (2026-07-05), BSD-2.
- **SeaweedFS:** 4.48, Apache-2.0. Supports S3 Object Lock in compliance mode. **Telemetry is on by default** (`-telemetry=false`).
- **Garage:** v2.4.1, AGPL-3.0. **No Object Lock, no versioning.**
- **MinIO:** **community repository archived 2026-04-25,** with no binaries or images since late 2025.
- **Decision:**
  - **Adopt restic now** for encrypted off-host copies.
  - **Adopt pgBackRest when** a customer needs point-in-time recovery or an RPO under 24 hours on the Compose topology. On Kubernetes, Postgres operations already belong to the customer.
  - **Adopt SeaweedFS when** Pin must host object-locked anchors itself; set telemetry off.
  - **Reject** Garage for anchors (no lock) and **reject** MinIO.
- **Partly disagree with section 7** listing pgBackRest as "clearly wins": it is the right tool, but its 2026 maintenance history belongs in the supplier assessment.

### 3.18 Supply chain and SBOM: Syft, Grype, Trivy, cosign, Renovate, Scorecard

- **Today:** not on the main branch (no `.github`). In progress in the CI slice.
- **Verified versions:** Syft v1.54.0, Grype v0.120.0, Trivy v0.75.0, cosign v3.1.3, Scorecard v5.5.0 (all Apache-2.0). Renovate 44.132.6 (**AGPL-3.0**, run as a separate bot, never linked). `@cyclonedx/cyclonedx-npm` 6.0.1 and `cargo-cyclonedx` 0.5.9 (Apache-2.0).
- **Decision:**
  - **Adopt now,** as the slice does.
  - Given the March 2026 Trivy compromise:
    - pin by SHA;
    - verify release checksums or cosign signatures for the binary;
    - mirror the vulnerability database for offline scans.
  - Syft and Grype are an equally valid pair. A second scanner is cheap insurance but not required.
- **Agree.**

### 3.19 API contract and SDK: fastify-type-provider-zod, @fastify/swagger, openapi-typescript, openapi-fetch, oasdiff, Spectral

- **Today:** built, by hand.
  - `docs/api/openapi.json` is maintained manually.
  - `scripts/generate-sdk.ts` (240 lines) emits `packages/sdk/client.ts` and `types.ts` using `x-sdk-*` extensions.
  - `packages/sdk/tests/client.test.ts` checks that every server route is documented. That catches missing paths, not schema drift.
- **Verified:**

  | Package | Version | Licence | Note |
  |---|---|---|---|
  | fastify-type-provider-zod | 7.0.0 (2026-06-24) | MIT | zod ≥4.1.5, Fastify 5, OpenAPI 3.1 |
  | @fastify/swagger | 9.9.1 (2026-09-30) | MIT | — |
  | openapi-typescript | 7.13.0 | MIT | — |
  | openapi-fetch | 0.17.0 | MIT | **maintenance mode** |
  | oasdiff | v1.33.0 | Apache-2.0 per README | — |
  | Spectral | 6.17.0 | Apache-2.0 | Scarf telemetry |
  | vacuum | v0.30.6 | MIT | — |

- **Decision:**
  - **Adopt now:** generated spec plus generated types (Rethink 2).
  - **Keep ours:** the client wrapper.
  - **Reject** openapi-fetch.
  - For linting, prefer vacuum, or run Spectral with telemetry disabled.
- **Risk:** the generated spec will differ from the hand-written one. Treat the first generated version as a reviewed diff, not a silent replacement. Within v1, changes must stay additive.

### 3.20 Migrations: dbmate, sqitch

- **Today:** built. `apps/server/src/migrations.ts`: numbered, contiguous, checksummed, under a lock. The runtime only verifies.
- **Verified:** dbmate v2.36.0, MIT, Go. sqitch v1.6.1, MIT, Perl.
- **Decision:** **Keep ours.** It is 126 lines, tested in `tests/migrations.test.ts`, and enforces the role split. sqitch's verify scripts are an idea worth copying: add an optional `NNNN_name.verify.sql` that the IQ runner executes. No tool needed.

### 3.21 Schema validation of JSON records: zod 4 `toJSONSchema`, pg_jsonschema

- **Today:** built and merged. `packages/core/lib/records/`, `docs/data-dictionary/schemas/*.json`, validate-on-write in `Store.put`.
- **Verified:** zod 4 has first-party `z.toJSONSchema()`; the latest is v4.6.5 against Pin's 4.1.12. pg_jsonschema v0.3.4 (2026-02-11), Apache-2.0, pgrx, slow cadence.
- **Decision:**
  - **Keep ours.**
  - **Reject pg_jsonschema:** a Rust extension to build and qualify for a check the application already makes. Typed tables with column constraints (the merged plan) are the better database-side defence.

### 3.22 Logging, metrics, alerts: pino, OpenTelemetry Collector, Grafana, Loki, Tempo, Prometheus, VictoriaMetrics

- **Today:** built and merged. pino through Fastify, with redaction and a test (`tests/operational-logging.test.ts`).
- **Verified:**
  - OTel Collector v0.162.0, Apache-2.0.
  - Grafana 13.2.3, Loki v3.7.8 and Tempo v3.1.0 are **AGPL-3.0, with usage reporting on by default**: Grafana `reporting_enabled`, `check_for_updates`; Loki `analytics.reporting_enabled`; Tempo `usage_report`.
  - Prometheus 3.15.0 and VictoriaMetrics v1.153.0 are Apache-2.0.
- **Decision:**
  - **Keep ours.** Document the customer's choice as `operations-logging.md` does.
  - **Adopt when** asked: a `/metrics` endpoint in Prometheus format, with no labels carrying content.
  - If Grafana tooling is recommended, list the four phone-home settings to switch off.

### 3.23 Rate limiting and multi-node state: @fastify/rate-limit with Valkey

- **Today:** built and merged. `@fastify/rate-limit` 11.2.0 with a Postgres UNLOGGED store (`apps/server/src/rate-limits.ts`, migration 0012).
- **Verified:** Valkey 9.1.2, BSD-3.
- **Decision:** **Keep ours.** The Postgres store already serves several replicas. **Reject** Valkey: one more service, and the review's premise (an in-memory limiter) is out of date.

### 3.24 Webhooks: Standard Webhooks, Svix

- **Today:** built. HMAC-SHA256 hex over `timestamp.delivery.body`, `x-pin-*` headers, durable deliveries (`apps/server/src/webhooks.ts`). The only destination is the loopback fixture.
- **Verified:**
  - The spec repository is Apache-2.0, published as "latest draft"; its steering committee includes Zapier, Twilio, Svix, Supabase, Kong and Mux.
  - npm `standardwebhooks` 1.1.1, MIT.
  - Svix server: MIT, Rust, needs Postgres and Redis.
- **Decision:**
  - **Adopt the spec now,** implemented directly (Rethink 1).
  - **Reject** a Svix server.
- **Agree with section 7.**

### 3.25 Push and email: web-push, ntfy, react-email

- **Today:**
  - Built: in-app notifications and email through SMTP or SES (`notifier.ts`, `email-*.ts`).
  - Not built: push.
- **Verified:**
  - **web-push 3.6.7 is MPL-2.0 (not MIT), last released 2024-01-16.** Web Push always reaches the browser vendors' push services.
  - ntfy v2.28.0, Apache-2.0 or GPLv2. iOS instant delivery needs the ntfy.sh upstream, which is egress.
  - react-email 6.11.0, MIT, with a heavy toolchain.
- **Decision:**
  - **Adopt web-push when** PWA push is scheduled. It is MPL, so linking is fine. Each push service host must be on the egress allowlist (invariant 12). Payloads carry titles and links only.
  - **Adopt ntfy when** a customer wants self-hosted mobile push.
  - **Keep ours** for email templates. They are titles and links; react-email's toolchain is not worth it.

### 3.26 Local and company inference: vLLM, llama.cpp, TabbyAPI, MLX

- **Today:** built as a client of an OpenAI-compatible endpoint. The DGX route sits behind the registry (`registry*.ts`, `model-routing.ts`). Pin hosts no inference engine.
- **Verified:**
  - **vLLM:** 0.30.0, Apache-2.0. **Usage stats are on by default** (`VLLM_NO_USAGE_STATS=1`). Several 2026 remote-code-execution CVEs; run ≥0.28.
  - **llama.cpp:** MIT, builds several times a day.
  - **TabbyAPI:** AGPL-3.0, CUDA only.
  - **MLX:** 0.32.3, MIT.
- **Decision:**
  - **Keep as is.** These are customer- or operator-run services that Pin only calls.
  - Add to the runbook: a vLLM deployment must set `VLLM_NO_USAGE_STATS=1` and pin a fixed release; record the engine and version in the registry provenance.

### 3.27 Model provenance: OpenSSF model-transparency, safetensors

- **Today:** built as fields. The registry stores `weightsDigest`, `tokenizerDigest` and a trust level (`registry-model.ts`), entered by an operator.
- **Verified:**
  - **model-signing:** 1.1.1 (2025-10-10), no release since, still classified "Alpha", Apache-2.0. Key-based or PKCS#11 signing works offline; keyless signing needs Fulcio and Rekor.
  - **safetensors:** 0.8.0, Apache-2.0.
- **Decision:** **Adopt when** a model supplier publishes model-signing bundles. Then Pin verifies the signature offline with the supplier's key, as an operator script (Python), and records the result. Not in the server.

### 3.28 Sandboxed tools and plugins: Extism, gVisor, Firecracker

- **Today:** not needed. Tools are fixed-schema server functions, and the browser fixture runs in its own container with no egress.
- **Verified:**
  - Extism runtime v1.30.0 is BSD-3, but the **JS SDK `@extism/extism` is still 2.0.0-rc13 from 2025-05-14.**
  - gVisor and Firecracker: Apache-2.0, active. Firecracker is Linux/KVM only.
- **Decision:** **Adopt when** customers author tools. Re-evaluate Extism then; its Node SDK is stale today. gVisor (`runsc`) is a cheap hardening step for the browser container, worth noting in the Helm values. **Agree with section 7.**

### 3.29 Desktop signing and updates: rcodesign, tauri-plugin-updater

- **Today:**
  - Built: ad-hoc signed (`"signingIdentity": "-"` in `apps/desktop/src-tauri/tauri.conf.json`).
  - Not built: the updater plugin (Cargo.toml lists dialog, global-shortcut and deep-link only).
- **Verified:**
  - **rcodesign 0.29.0 was released 2024-11-29.** The repository is in maintenance mode (mostly Dependabot activity, 111 open issues).
  - **tauri-plugin-updater 2.13.1** (2026-09-29), Apache-2.0 or MIT. Minisign signatures cannot be disabled; it checks only when the app calls `check()`.
- **Decision:**
  - **Reject rcodesign for now.** Builds happen on a Mac; Apple's `codesign` and `notarytool` are the supported path.
  - **Adopt tauri-plugin-updater when** signed distribution starts. Point it at an admin-pinned manifest URL from managed configuration; never auto-latest.
  - Windows Authenticode signing is a separate tool decision for the Windows slice.
- **Disagree with section 7** listing rcodesign as "clearly wins".

### 3.30 Document viewing with citations: react-pdf, docx-preview, diff2html

- **Today:** built simply. `apps/web/src/SourceViewer.tsx` shows extracted text with citations; `DiffPreview.tsx` has a hand-written line diff. No PDF rendering.
- **Verified:**
  - **react-pdf 11.0.0** (2026-09-10), MIT. It pins pdfjs-dist 6.3.289, which includes the fix for **CVE-2026-16633** (script execution when scripting is enabled; affects ≥5.6.83).
  - docx-preview 0.4.x, Apache-2.0, single maintainer, no sanitisation.
  - diff2html 3.4.56, MIT.
- **Decision:**
  - **Adopt react-pdf when** page-level citation highlighting is built. Use ≥11, with `enableScripting: false` and `isEvalSupported: false`; the existing CSP already forbids inline scripts.
  - **Reject docx-preview.** Unsanitised HTML from customer DOCX is an invariant 10 risk; show a server-side text or PDF rendering instead.
  - **Keep the diff ours** until reviewers need word-level or side-by-side diffs. Then adopt diff2html, a small, MIT, render-only library.
- **Server note:** `pdf-parse` bundles pdfjs-dist 5.4.296, which is below the affected range and has no scripting in extraction. Pin it there.

### 3.31 Long-term archiving: LibreOffice headless, veraPDF, Gotenberg

- **Today:** not built.
- **Verified:**
  - LibreOffice 26.8.0: MPL-2.0, plus LGPLv3+ for new contributions.
  - Gotenberg 8.37.0: MIT, image about 700 MB, does PDF/A-1b to 3b.
  - veraPDF 1.30.2: GPLv3+ or MPLv2+. The REST image is about 75 MB and its README calls it a "development prototype".
- **Decision:** **Adopt when** a customer's archiving SOP requires PDF/A. Use Gotenberg as an internal-only sidecar with URL fetching disabled, and the veraPDF CLI as the validation step. Both are separate services, so nothing is linked.

### 3.32 Requirements and traceability: Sphinx-Needs, StrictDoc, Allure, ReportPortal

- **Today:**
  - Built in part: the acceptance matrix (`docs/qualification/acceptance.md`) and the regulatory mapping (`docs/qualification/regulatory-mapping.md`).
  - In progress: the CI slice emits `junit.xml` plus `environment.json`, the stated input for the matrix.
- **Verified:**

  | Tool | Version | Licence | Note |
  |---|---|---|---|
  | Sphinx-Needs | 8.5.0 | MIT | ReqIF only via the separate ubConnect |
  | StrictDoc | 0.30.1 | Apache-2.0 | ReqIF built in |
  | Allure 3 | 3.20.0 | Apache-2.0 | `allure-node-test` reporter exists; full features need Node ≥26.1 |
  | ReportPortal | 26.0.5 | Apache-2.0 | OpenSearch, RabbitMQ, MinIO and about ten services; Google Analytics on by default |

- **Decision:**
  - **Keep ours:** test tags and a small generator.
  - **Adopt StrictDoc when** a customer QA asks for ReqIF or a requirements tool. It is a build-time Python tool, nothing shipped.
  - **Reject** Sphinx-Needs and ReportPortal.
  - Allure is optional for nicer reports.
- **Agree with section 7.**

### 3.33 Test quality: fast-check, Stryker

- **Today:** not built.
- **Verified:** fast-check 4.10.2, MIT. `@stryker-mutator/core` 10.0.0, Apache-2.0, Node ≥22.
- **Decision:** **Adopt now** (Rethink 3).

### 3.34 Reference chat clients: LibreChat, Open WebUI

- **Not adopted; for benchmarking only.**
- **LibreChat:** v0.8.8, MIT, **acquired by ClickHouse (2025-11-04).**
- **Open WebUI:** v0.11.4.
  - **Custom "Open WebUI License"** since v0.6.6 (April 2025): BSD-3 plus a branding clause.
  - It is not OSI-approved by the project's own statement, and requires a CLA.
  - A further change in v0.9.0 (2026-04) is reported by secondary sources only (UNVERIFIED).
- **Decision:** benchmark only. Never vendor code from Open WebUI.

### 3.35 Housekeeping found while checking

- `@sinclair/typebox` 0.34.41 is declared in the root `package.json` but imported nowhere in Pin's code (`grep` over `apps`, `packages`, `scripts`, `tests` finds no match). Pi's `pi-ai` depends on its own `typebox` package. **Remove it** (the review's item is correct).
- Pi 1.0.2 is out. The upgrade is gated by `scripts/patch-pi-dependency.mjs`, which refuses any version other than 1.0.0. Review it in the threat-model slice.

---

## 4. Section 7 reconciled

| Section 7 row | Verdict | Evidence |
|---|---|---|
| Agent loop: custom; at most the AI SDK as a provider client | **Agree**, with a sharper fallback | AI SDK `maxRetries: 2` default and Vercel Gateway default for string ids (3.1). A plain OpenAI-compatible client covers all current routes. |
| Authorization: custom | **Agree** | 3.13 |
| Trail anchoring: custom plus object lock or RFC 3161 | **Agree, stronger** | immudb is BSL 1.1, not just "a second database"; public Rekor is public metadata (3.4). |
| Budget: custom ledger; LiteLLM only as a customer adapter | **Agree, stronger** | LiteLLM PyPI compromise in March 2026; Prisma migrations at startup (3.2). |
| Identity: native SCIM, no bundled Keycloak | **Agree** | Keycloak 26.8 now has GA inbound SCIM, which makes it a better CI reference, not a reason to bundle it (3.12). |
| Evaluation runner: custom | **Agree** | promptfoo is OpenAI-owned with telemetry on; Inspect can still target Pin's gateway (3.10). |
| LLM tracing: OpenTelemetry, no Langfuse | **Agree, stronger** | Langfuse sends telemetry by default, needs about six containers and is owned by ClickHouse (3.11). |
| Secrets: file secrets plus optional KMS; Node AES-GCM; "Tink's JavaScript implementation is archived" | **Agree; the claim is correct** | Monorepo archived 2024-04-17; JS was alpha; no successor repo (3.16). Add the rewrap job. |
| Webhooks: implement the spec directly; keep workers until multi-node, then pg-boss; "pg-boss/Graphile Worker run their own DDL at startup" | **Agree on the decision; the claim is half right** | Graphile Worker: yes, no skip, owner role expected. pg-boss: default yes, but `migrate: false` and `createSchema: false` plus `pg-boss plans` SQL fit our migration runner; residual DDL exists only in partitioned queues and supervisor index builds (3.6). |
| Traceability: test tags plus a small generator | **Agree** | StrictDoc when ReqIF is requested (3.32). |
| Tool sandbox: no Extism yet | **Agree** | Extism JS SDK stuck at an rc from May 2025 (3.28). |
| Privacy: custom client-side; Presidio server-side for NER | **Agree** | Presidio now has German recognisers built in (3.9). |
| "Libraries that clearly win" | **Agree, except as noted** | rcodesign: no release since 2024-11 (3.29). @signpdf: PAdES-B-B only (3.14). pgBackRest: right tool with a 2026 continuity episode (3.17). openapi-typescript yes, openapi-fetch no (3.19). Trivy needs SHA pins after the March 2026 compromise (3.18). |

---

## 5. Licence table

All rows checked on **2026-10-04**. "Link into core" means import or bundle into the Apache-2.0 server, web or desktop code. "Service" means the component may only run as a separate process or container.

| Pick | Version checked | Licence (verified) | Link into core? | Source |
|---|---|---|---|---|
| Vercel AI SDK (`ai`) | 7.0.127 | Apache-2.0 | Yes | https://github.com/vercel/ai, https://registry.npmjs.org/ai/latest |
| Mastra (`@mastra/core`) | 1.74.0 | Apache-2.0, plus `ee/` under the Mastra EE licence (dev only) | No (ee code in package paths) | https://github.com/mastra-ai/mastra/blob/main/LICENSE.md, https://github.com/mastra-ai/mastra/blob/main/ee/LICENSE |
| Pi SDK (`@earendil-works/pi-*`) | 1.0.2 (Pin pins 1.0.0) | MIT | Yes (in use) | https://github.com/earendil-works/pi |
| LiteLLM | 1.104.0 | MIT, plus `enterprise/` proprietary | Service | https://github.com/BerriAI/litellm/blob/main/LICENSE |
| Bifrost | 2.2.5 | Apache-2.0 (enterprise tier UNVERIFIED) | Service | https://github.com/maximhq/bifrost |
| MCP TypeScript SDK | 1.32.0 / 2.3.0 | Apache-2.0 (older contributions MIT) | Yes | https://github.com/modelcontextprotocol/typescript-sdk/blob/main/LICENSE |
| immudb | 1.11.2 | **BSL 1.1** (since 2023-12-20) | No | https://raw.githubusercontent.com/codenotary/immudb/master/LICENSE |
| Rekor v2 (rekor-tiles) | 2.3.0 | Apache-2.0 | Service | https://github.com/sigstore/rekor-tiles |
| pkijs | 3.4.1 | BSD-3-Clause | Yes | https://github.com/PeculiarVentures/PKI.js |
| pgaudit | 17.1 / 18.0 | PostgreSQL | DB extension | https://raw.githubusercontent.com/pgaudit/pgaudit/main/LICENSE |
| pg-boss | 12.36.0 | MIT | Yes | https://github.com/timgit/pg-boss |
| Graphile Worker | 0.18.0 | MIT | Yes (rejected for fit) | https://github.com/graphile/worker |
| Temporal | 1.32.0 | MIT | Service | https://github.com/temporalio/temporal |
| Docling / docling-serve | 2.133.0 / 1.36.0 | MIT (model weights: own licences) | Service | https://github.com/docling-project/docling, https://github.com/docling-project/docling-serve |
| pandoc | 3.12 | **GPL-2.0-or-later** | No; separate process only | https://github.com/jgm/pandoc/blob/main/COPYRIGHT |
| pgvector | 0.8.7 | PostgreSQL | DB extension | https://github.com/pgvector/pgvector |
| pgvectorscale | 0.9.1 | PostgreSQL | DB extension | https://github.com/timescale/pgvectorscale |
| ParadeDB pg_search | 0.26.0 | **AGPL-3.0** | No | https://github.com/paradedb/paradedb/blob/main/LICENSE |
| pg_textsearch | 1.5.1 | PostgreSQL | DB extension | https://github.com/timescale/pg_textsearch |
| Presidio | 2.2.364 | MIT (Python) | Service | https://github.com/microsoft/presidio |
| LLM Guard | 0.3.16 (archived) | MIT | Rejected | https://github.com/protectai/llm-guard |
| NeMo Guardrails | 0.24.1 | Apache-2.0 (Python) | Service | https://github.com/NVIDIA-NeMo/Guardrails |
| Inspect AI | 0.3.276 | MIT (Python) | Tool | https://pypi.org/project/inspect-ai/ |
| promptfoo | 0.123.1 | MIT (OpenAI-owned) | Rejected | https://github.com/promptfoo/promptfoo/blob/main/LICENSE |
| Langfuse | 4.50.0 | MIT, plus `ee/` proprietary | Service (rejected) | https://github.com/langfuse/langfuse/blob/main/LICENSE |
| OpenTelemetry JS | sdk-node 0.222.0, core 2.11.0 | Apache-2.0 | Yes | https://github.com/open-telemetry/opentelemetry-js |
| Arize Phoenix | 20.19.0 | **Elastic License 2.0** | No | https://github.com/Arize-ai/phoenix/blob/main/LICENSE |
| Keycloak | 26.8.0 | Apache-2.0 | Service | https://github.com/keycloak/keycloak, https://www.keycloak.org/2026/10/keycloak-2680-released |
| authentik | 2026.8.3 | MIT, plus enterprise directory | Service | https://raw.githubusercontent.com/goauthentik/authentik/main/LICENSE |
| SCIMMY / scimmy-routers | 1.3.5 / 1.3.2 | MIT | Yes (routers Express-only) | https://github.com/scimmyjs/scimmy |
| scim-patch | 0.9.3 | Unlicense | Yes | https://github.com/thomaspoignant/scim-patch |
| @simplewebauthn/server | 14.0.3 | MIT | Yes | https://github.com/MasterKale/SimpleWebAuthn |
| Cedar (`@cedar-policy/cedar-wasm`) | 4.13.0 | Apache-2.0 | Yes | https://github.com/cedar-policy/cedar |
| OpenFGA | 1.21.0 | Apache-2.0 | Service | https://github.com/openfga/openfga |
| @signpdf/signpdf | 3.3.0 | MIT | Yes | https://github.com/vbuch/node-signpdf |
| EU DSS | 6.5 | LGPL-2.1 (Java) | Service | https://github.com/esig/dss |
| pdfkit | 0.20.2 (per audit slice) | MIT | Yes | https://github.com/foliojs/pdfkit (not re-verified here) |
| @cantoo/pdf-lib | 2.11.1 | MIT | Yes | https://github.com/cantoo-scribe/pdf-lib |
| OpenBao | 2.7.1 | MPL-2.0 | Service | https://github.com/openbao/openbao |
| SOPS | 3.13.3 | MPL-2.0 | Tool | https://github.com/getsops/sops |
| age | 1.3.2 | BSD-3-Clause | Tool | https://github.com/FiloSottile/age |
| Tink | archived monorepo; no JS | Apache-2.0 | Rejected | https://github.com/tink-crypto/tink |
| pgBackRest | 2.59.3 | MIT | Tool | https://pgbackrest.org/news.html |
| restic | 0.19.1 | BSD-2-Clause | Tool | https://github.com/restic/restic |
| SeaweedFS | 4.48 | Apache-2.0 (telemetry on by default) | Service | https://github.com/seaweedfs/seaweedfs |
| Garage | 2.4.1 | **AGPL-3.0** | No | https://git.deuxfleurs.fr/Deuxfleurs/garage |
| MinIO | archived 2026-04-25 | AGPL-3.0 | Rejected | https://github.com/minio/minio |
| Syft / Grype | 1.54.0 / 0.120.0 | Apache-2.0 | Tool | https://github.com/anchore/syft, https://github.com/anchore/grype |
| Trivy | 0.75.0 | Apache-2.0 | Tool | https://github.com/aquasecurity/trivy, https://www.aquasec.com/blog/trivy-supply-chain-attack-what-you-need-to-know/ |
| cosign | 3.1.3 | Apache-2.0 | Tool | https://github.com/sigstore/cosign |
| OpenSSF Scorecard | 5.5.0 | Apache-2.0 | Tool | https://github.com/ossf/scorecard |
| Renovate | 44.132.6 | **AGPL-3.0** | Tool (bot, never linked) | https://github.com/renovatebot/renovate |
| CycloneDX npm / cargo | 6.0.1 / 0.5.9 | Apache-2.0 | Tool | https://github.com/CycloneDX/cyclonedx-node-npm, https://github.com/CycloneDX/cyclonedx-rust-cargo |
| fastify-type-provider-zod | 7.0.0 | MIT | Yes | https://github.com/turkerdev/fastify-type-provider-zod |
| @fastify/swagger | 9.9.1 | MIT | Yes | https://github.com/fastify/fastify-swagger |
| openapi-typescript | 7.13.0 | MIT | Dev tool | https://github.com/openapi-ts/openapi-typescript |
| openapi-fetch | 0.17.0 (maintenance mode) | MIT | Rejected | https://github.com/openapi-ts/openapi-typescript/discussions/2559 |
| oasdiff | 1.33.0 | Apache-2.0 (per README; LICENSE file not opened) | Tool | https://github.com/oasdiff/oasdiff |
| Spectral | 6.17.0 | Apache-2.0 (Scarf telemetry) | Tool | https://github.com/stoplightio/spectral |
| vacuum | 0.30.6 | MIT | Tool | https://github.com/daveshanley/vacuum |
| dbmate / sqitch | 2.36.0 / 1.6.1 | MIT | Rejected (keep runner) | https://github.com/amacneil/dbmate, https://github.com/sqitchers/sqitch |
| zod | 4.6.5 (Pin 4.1.12) | MIT | Yes (in use) | https://zod.dev/v4 |
| pg_jsonschema | 0.3.4 | Apache-2.0 | Rejected | https://github.com/supabase/pg_jsonschema |
| pino | 10.4.0 (Pin 9.14 via Fastify) | MIT | Yes (in use) | https://github.com/pinojs/pino |
| @fastify/rate-limit | 11.2.0 | MIT | Yes (in use) | https://github.com/fastify/fastify-rate-limit |
| @fastify/helmet | 13.1.1 | MIT | Yes (in use) | https://github.com/fastify/fastify-helmet |
| Valkey | 9.1.2 | BSD-3-Clause | Rejected | https://github.com/valkey-io/valkey |
| OTel Collector | 0.162.0 | Apache-2.0 | Service | https://github.com/open-telemetry/opentelemetry-collector-contrib |
| Grafana / Loki / Tempo | 13.2.3 / 3.7.8 / 3.1.0 | **AGPL-3.0** | No | https://github.com/grafana/grafana/blob/main/LICENSING.md |
| Prometheus / VictoriaMetrics | 3.15.0 / 1.153.0 | Apache-2.0 | Service | https://github.com/prometheus/prometheus, https://github.com/VictoriaMetrics/VictoriaMetrics |
| Standard Webhooks (`standardwebhooks`) | spec draft; npm 1.1.1 | Apache-2.0 (repo), MIT (npm) | Dev/test only | https://github.com/standard-webhooks/standard-webhooks |
| Svix server | 1.101.0 (date UNVERIFIED) | MIT | Rejected | https://github.com/svix/svix-webhooks |
| web-push | 3.6.7 (2024-01-16) | **MPL-2.0** | Yes (file-level copyleft) | https://github.com/web-push-libs/web-push |
| ntfy | 2.28.0 | Apache-2.0 or GPLv2 | Service | https://github.com/binwiederhier/ntfy |
| react-email | 6.11.0 | MIT | Rejected | https://github.com/resend/react-email |
| vLLM | 0.30.0 | Apache-2.0 (usage stats on) | Service | https://github.com/vllm-project/vllm, https://docs.vllm.ai/en/latest/usage/usage_stats.html |
| llama.cpp | b11393 | MIT | Service | https://github.com/ggml-org/llama.cpp |
| TabbyAPI | no releases | **AGPL-3.0** | No | https://github.com/theroyallab/tabbyAPI |
| MLX / mlx-lm | 0.32.3 / 0.32.0 | MIT | Service | https://github.com/ml-explore/mlx |
| model-signing | 1.1.1 (Alpha) | Apache-2.0 | Tool | https://pypi.org/project/model-signing/ |
| safetensors | 0.8.0 | Apache-2.0 | Tool | https://github.com/huggingface/safetensors |
| Extism | runtime 1.30.0; JS SDK 2.0.0-rc13 | BSD-3-Clause | Not now | https://github.com/extism/extism |
| gVisor / Firecracker | 20260928.0 / 1.17.0 | Apache-2.0 | Runtime | https://github.com/google/gvisor, https://github.com/firecracker-microvm/firecracker |
| rcodesign | 0.29.0 (2024-11-29) | MPL-2.0 | Tool (rejected now) | https://crates.io/crates/apple-codesign |
| tauri-plugin-updater | 2.13.1 | Apache-2.0 or MIT | Yes | https://github.com/tauri-apps/plugins-workspace |
| react-pdf / pdfjs-dist | 11.0.0 / 6.4.299 | MIT / Apache-2.0 | Yes | https://github.com/wojtekmaj/react-pdf, https://github.com/mozilla/pdf.js/security |
| docx-preview | 0.4.1 | Apache-2.0 | Rejected | https://github.com/VolodymyrBaydalka/docxjs |
| diff2html | 3.4.56 | MIT | Yes (when needed) | https://github.com/rtfpessoa/diff2html |
| mammoth | 1.13.0 | BSD-2-Clause | Yes (in use) | https://github.com/mwilliamson/mammoth.js |
| LibreOffice | 26.8.0 | MPL-2.0 (+LGPLv3+) | Service | https://www.libreoffice.org/about-us/licenses/ |
| Gotenberg | 8.37.0 | MIT | Service | https://github.com/gotenberg/gotenberg |
| veraPDF | 1.30.2 | GPLv3+ or MPLv2+ | Service / CLI | https://github.com/veraPDF/veraPDF-library |
| Sphinx-Needs | 8.5.0 | MIT (Python) | Rejected | https://github.com/useblocks/sphinx-needs |
| StrictDoc | 0.30.1 | Apache-2.0 (Python) | Tool (when) | https://github.com/strictdoc-project/strictdoc |
| Allure 3 / allure-node-test | 3.20.0 / 3.13.0 | Apache-2.0 | Dev tool | https://github.com/allure-framework/allure3 |
| ReportPortal | 26.0.5 | Apache-2.0 (open core) | Rejected | https://github.com/reportportal/reportportal |
| fast-check | 4.10.2 | MIT | Dev | https://github.com/dubzzz/fast-check |
| Stryker | 10.0.0 | Apache-2.0 | Dev | https://github.com/stryker-mutator/stryker-js |
| LibreChat | 0.8.8 | MIT (ClickHouse-owned) | Benchmark only | https://github.com/danny-avila/LibreChat |
| Open WebUI | 0.11.4 | **Open WebUI License** (BSD-3 + branding clause, not OSI) | No | https://docs.openwebui.com/license/ |

**Could not verify:**
- immudb telemetry defaults.
- `@earendil-works/pi-telemetry` defaults.
- The Bifrost enterprise source status.
- The current ParadeDB telemetry default.
- The Svix server release year.
- The Open WebUI v0.9.0 licence change (primary source).
- The Earendil acquisition of Pi (secondary sources only).
- That oasdiff makes no network calls during `breaking`.
- That Swagger UI's online validator is off by default in `@fastify/swagger-ui`.
- EasyOCR's German model coverage.
- Who maintains pgBackRest alongside its current maintainer.

Before adopting any of these, re-check the source.
