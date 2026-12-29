# Runtime threat model: Pi SDK and the in-house loop

Status: 4 October 2026. Scope: `packages/runtime-pi`, the engine boundary used by `apps/server/src/run-lifecycle.ts`.
Pin runs every governed model turn on the server; this document explains why that engine is the Pi SDK today, how Pi's coding-agent capabilities are kept out, what the residual supplier risk is, and the measured Pin-owned fallback that can replace Pi.

## 1. Why Pi, and what Pin uses from it

The plan ranks "Pin on Pi" first (implementation plan, section 2): an exactly pinned agent loop that already handles streaming, tool-call turns, session state and provider quirks, behind a Pin-owned boundary. Pin uses only this subset:

| Pin uses | Pi part | Pin code |
|---|---|---|
| Agent loop: prompt → model turn → tool calls → next turn | `createAgentSession`, `session.agent` | `engine.ts` |
| OpenAI-compatible streaming chat completions | `openAICompletionsApi().streamSimple` from `pi-ai` | `stream.ts` (`AdmittedStream`) |
| Tool calling with typed schemas | `customTools` with TypeBox `parameters` | broker tools in `apps/server/src/tools.ts` |
| Session snapshot for conversation continuity | `SessionManager.inMemory` | `engine.ts` (`restoreHistory`, `result`) |

Everything else in Pi (terminal UI, built-in file and shell tools, extensions, skills, prompt templates, MCP, code mode, model catalogue refresh, OAuth, other providers) is unused and disabled as below.

## 2. What is disabled and how it is enforced

Every Pi input is explicit; nothing is discovered from the host.

| Pi capability | Pin setting | Enforced in | Test |
|---|---|---|---|
| Built-in shell and filesystem tools (`bash`, `read`, `write`, `edit`, `grep`, `find`, `ls`, `powershell`) | `noTools: 'builtin'`; only broker tools are passed; a tool with a built-in name is refused before the session exists | `guard.ts` `admitProfile`, `engine.ts` `createSession` | `engine.test.ts` "model, preset and builtin tool choices cannot inherit ambient capabilities" (both engines) |
| Extension loading, skills, prompt templates, themes, `AGENTS.md` discovery | `PinResources` returns empty lists for every loader; `expandPromptTemplates: false` | `resources.ts` | same test (unknown preset refused); `resources.test.ts` |
| Ambient project/home discovery | `cwd: '/pin-governed-runtime'`, `agentDir: '/pin-disabled-ambient-resources'` (non-existent paths), in-memory session and settings managers | `engine.ts` | — (structural; no file is read) |
| Model catalogue and credential discovery | `ModelRuntime` with in-memory stores, `modelsPath: null`, `allowModelNetwork: false`, `refreshOnCreate: false`; one provider registered from the approved Registry revision; key passed explicitly | `engine.ts`, `models.ts` | "model, preset and builtin tool choices…" (missing credential, mismatched route, endpoint with credentials) |
| Model calls outside admission | `session.agent.streamFunction` replaced: every call goes through `AdmittedStream`, which checks the window, reserves, then dispatches | `stream.ts` | "failed admission prevents generation and settlement"; "each tool cycle requires another reservation…" |
| Dispatch without a signed admission | `onAttempt` returns an Ed25519 admission ticket issued after the reservation; both engines refuse to dispatch without one and send it as the `pin-admission-ticket` header ([admission tickets](admission-tickets.md)) | `guard.ts` `admittedTicket`, `stream.ts`, `loop-provider.ts`, `apps/server/src/admission-tickets.ts` | `engine.test.ts` "every dispatched attempt carries a valid ticket…", "an admitted attempt without a ticket is not dispatched…"; `parity.test.ts` HTTP cases; `tests/admission-tickets.test.ts` |
| Auto-compaction (hidden summarising model call) | `compaction: { enabled: false }` | `engine.ts` settings | — (settings), covered indirectly: every dispatched call is admitted |
| Provider retries | `retry.enabled: false`, `maxRetries: 0` in settings and per request | `engine.ts`, `stream.ts` | `parity.test.ts` "a provider error is not retried and settles as uncertain" (exactly one request) |
| Reasoning / thinking tokens | `thinkingLevel: 'off'`; DeepSeek requests force `thinking: disabled` | `engine.ts`, `stream.ts` `payload` | — |
| Unbounded tool loops | at most 2 admitted model turns; at most 4 tool executions; sequential execution | `stream.ts`, `engine.ts` `configureAgent` | "each tool cycle requires another reservation and a third model turn is blocked" |
| Output beyond the approved cap | `max_tokens` forced to the frozen cap in the provider payload | `stream.ts` `payload` | `parity.test.ts` "streamed text, request cap, usage settlement"; `tests/model-limits.test.ts` |

Authority never comes from Pi: every broker tool re-checks the run, policy and grant on each call (`tools.ts`), Trail events are mandatory (a failed write stops the run: "mandatory event failure interrupts the run"), and the restored Pi session is execution material only; its system messages are dropped and rebuilt from the currently authorised profile.

## 3. Installation checks

The root postinstall and both server image stages run `scripts/check-pi-dependencies.mjs`. Pi 1.10.0 no longer ships the old shrinkwrap. npm installs the locked versions. The checker reads the lockfile and installed packages without replacing files. It refuses changes to the reviewed Pi SDK, brace-expansion, minimatch or undici versions, unexpected nested copies or a reintroduced Pi shrinkwrap. Review the dependency tree before updating these pins.

## 4. Supply chain

The run manifest records `@earendil-works/pi-coding-agent@1.10.0`. The engine tests compare that identity with the installed version.

**Update procedure:** no automatic or ranged updates. A Pi update is a reviewed change: read the upstream changelog and diff of `pi-coding-agent`, `pi-ai` and `pi-agent-core`; check new defaults for discovery, tools, retries, compaction and network access; update the install check; run the runtime suite against both engines (`engine.test.ts`, `parity.test.ts`) and the full server suite; record the new identity, which changes every new run's configuration digest. A planned CI/SBOM step (review item 1) should add `npm audit` and a CycloneDX SBOM to this procedure.

## 5. Attack scenarios

| Scenario | Path | Mitigations | Evidence |
|---|---|---|---|
| Prompt injection to tool misuse | Source text or a tool result instructs the model to call a tool, exfiltrate data or loop | Only broker tools with fixed schemas exist; each call re-checks authority; reads never authorise writes (writes are proposals behind a human gate); at most 2 turns and 4 tool calls; tool output is untrusted data in the prompt; no shell or filesystem tool exists to reach | `engine.test.ts` tool-cycle and builtin-tool tests (both engines); `parity.test.ts` "refuses tool arguments outside the fixed schema"; `tests/agents.test.ts` "tools are the intersection of agent tools and current policy" |
| Prompt injection to cost | Injected text makes the model generate long output or force extra calls | Output capped by `max_tokens` at the approved cap; every call is reserved at the worst case first; turns bounded | `tests/model-limits.test.ts` "budget reservation prices the configured output cap…", "an engine that reserves less output than the frozen cap is stopped before dispatch" |
| Malicious or careless Pi update | A new version turns on discovery, retries, telemetry or a tool by default, or ships compromised code | Exact pin and lockfile, install check refuses unknown Pi versions; review procedure above; Pin replaces Pi's stream function, so model calls cannot bypass admission even if Pi adds retries; engine identity in every manifest; the in-house loop can be selected without code change (`PIN_RUNTIME_ENGINE=pin`). Residual: a compromised package runs with the server's privileges at import time; the loop removes that dependency from the dispatch path but the package is still installed | `engines.test.ts` identity check; full suite with `PIN_RUNTIME_ENGINE=pin` |
| Guard bypass | A code change passes a built-in tool, an ambient path or an unadmitted model call | One shared guard (`guard.ts`) for both engines; builtin tool names refused; stream function always replaced; tests run against both engines | `engine.test.ts` (both engines), `parity.test.ts` |
| Context overflow or silent truncation | Long documents exceed the window and are cut, so the model reports evidence as "missing" | Inputs and sources are checked against the route's approved input limit and refused with an explicit 413 before anything is stored or sent; nothing is cut | `engine.test.ts` "window overflow is refused before admission"; `tests/model-limits.test.ts` "sources that overflow the window are refused rather than silently cut" |
| Credential leakage via the model or logs | Key echoed by provider errors or tool output | Key passed per request, never placed in the prompt; redacted from events, errors and snapshots. With the egress gateway (section 9) the app never holds the key | existing redaction in both engines; `tests/egress-gateway.test.ts` |

## 6. Configurable model limits

Each approved Registry revision carries `contextWindowTokens`, `maxOutputTokens`, optional `maxInputTokens` and `maxInstructionTokens` (bounds in `limits.ts`, validation in `registry-model.ts`); they are part of the revision, the resolved route and therefore the run manifest and configuration digest. Agents (`maxOutputTokens` on the agent) and single requests (gateway `max_tokens`, run `maxOutputTokens`) may lower the output cap, never raise it. Token counts for refusal use a tokenizer-free estimate (three UTF-8 bytes per token); budget reservations keep the byte count, which never undercounts. Revisions stored before these fields existed resolve to the values enforced then (32,768 / 1,024 / derived / 4,096). Seeds: `test` 32,768 / 1,024; `deepseek` 1,000,000 window (provider documents 1M context and 384K maximum output, api-docs.deepseek.com, checked 4 Oct 2026) with 8,192 output and 131,072 input to keep one attempt's worst case small against the USD 5 demo allowance; `local` 32,768 / 4,096 unless `PIN_LOCAL_CONTEXT_WINDOW` / `PIN_LOCAL_MAX_OUTPUT_TOKENS` state the served window, because the DGX route's served context length is not attested.

## 7. The in-house loop (`PIN_RUNTIME_ENGINE=pin`)

`loop-engine.ts`, `loop-provider.ts`, `loop-tools.ts`, `loop-session.ts` implement the same `EngineRunner` contract: OpenAI-compatible streaming chat completions over `fetch` (no redirects, 45 s timeout, no retries), broker tools with fixed JSON-schema validation (unknown properties refused), at most two admitted turns and four tool executions, the same admission, settlement and Trail callbacks and the same event names (so content sealing applies), cancellation through the run's abort signal, and a session snapshot that refuses snapshots from another engine. Guard, prompts, limits and the test provider are shared with the Pi adapter. The default stays `pi`; any other value than `pi` or `pin` stops startup.

### Why custom code and not a framework

The loop is the authority boundary: admission, budget, privacy and Trail calls sit between every step. A reviewer must be able to read it whole. Frameworks (Mastra, or the AI SDK's agent and tool-loop helpers) hide exactly the steps where those calls belong and would be a second system to qualify. The only candidate worth measuring was the Vercel AI SDK as a thin provider client.

| Option | Licence, version | Added packages | Pin code for the loop | Verdict |
|---|---|---|---|---|
| Pi SDK (historical comparison) | MIT, 1.0.0 | 147 (26 platform binaries), ~500 MB | 425 lines adapter (`engine.ts`, `stream.ts`, `models.ts`, `resources.ts`) | keep as default until the loop has run on real routes |
| AI SDK as provider client (`@ai-sdk/openai-compatible` 3.0.62, `ai` 7.0.127 for `streamText`) | Apache-2.0 | 8 (`@ai-sdk/provider`, `provider-utils`, `undici`, `eventsource-parser`, `@workflow/serde`, `json-schema`, `@standard-schema/spec`, the client), ~11 MB; 11 with `ai` (~22 MB) | would remove ~70 lines of SSE and tool-delta parsing, add an adapter to its stream-part types | not adopted: the saving is small and it adds packages, an HTTP stack (`undici`) and a second schema layer |
| Hand-rolled (chosen) | Pin, Apache-2.0 | 0 | 491 lines (`loop-*.ts`) plus 161 shared with the Pi adapter | adopted as the fallback |

Measurements (Apple Silicon, Node 24, `scripts/bench-runtime-engines.ts`, 200 runs after 20 warm-up, engine overhead only, no inference):

| Case | Pi p50 / p95 per model step | Pin loop p50 / p95 |
|---|---|---|
| `test` route, chat | 1.47 / 2.21 ms | 0.007 / 0.011 ms |
| `test` route, tool cycle | 0.81 / 1.24 ms | 0.007 / 0.010 ms |
| Loopback OpenAI-compatible stub over HTTP | 2.19 / 3.14 ms | 0.16 / 0.22 ms |

Both are negligible against model latency (seconds). Test parity: all nine runtime cases in `engine.test.ts` run against both engines and pass; `parity.test.ts` checks identical output, attempts, settlement outcomes and event order on the `test` route and over HTTP (streamed text, request cap, fragmented tool calls, no retry on error); the full server suite (`tests/*.test.ts`, 251 tests) also passes unchanged with `PIN_RUNTIME_ENGINE=pin`, as it does with Pi.

**Could it replace Pi?** For Pin's present use (one OpenAI-compatible API, text only, broker tools, two turns), yes: it covers every behaviour Pin relies on, removes 147 packages from the dispatch path and is short enough to review in full. Missing before it becomes the default: a run against the real DGX and DeepSeek routes (only the loopback stub and the `test` route were exercised; no paid call was made), provider quirks Pi absorbs (reasoning-content fields, non-standard usage fields beyond `cached_tokens` / `prompt_cache_hit_tokens`, error bodies inside the stream), a finish-reason `length` notice to the user, parallel tool calls (the loop runs them sequentially, as Pi is configured to), image or other non-text input, and other provider APIs. Broker tool schemas are still written with Pi's re-exported TypeBox `Type`; removing Pi entirely would need a direct schema builder or plain JSON Schema there. Session snapshots are engine-specific, so switching engines starts conversations afresh (the configuration digest changes anyway).

## 8. Untrusted document parsing (invariant 10)

Status: 9 November 2026. Invariant 10 says untrusted content never runs in a privileged context. Until this date the server parsed uploaded PDFs (`pdf-parse` with `pdfjs-dist`) and DOCX (`mammoth` with `jszip` and `@xmldom/xmldom`) in the same process that holds the content KEK, the Trail anchor signing key, provider credentials and the database role. A parser bug reachable from a crafted upload would have exposed all of them.

**What moved.** The parsing code moved unchanged into the extraction worker, `apps/extract` (`@pin/extract`), built by `deploy/Dockerfile.extract` and run as the compose service and Helm Deployment `extract`. The server keeps routing only (`extractor.ts`): it sends PDF and DOCX bytes to the worker over internal HTTP with a shared bearer token (`extract-worker.ts`), validates the answer against a strict schema, and decides OCR routing on the returned page texts. TXT and Markdown are still decoded in the server (no parser). Details, limits and the refusal table: [document extraction](document-extraction.md#extraction-worker-invariant-10).

**What is now out of the authority process.**

| Item | Before | Now |
|---|---|---|
| `pdf-parse`, `pdfjs-dist`, `mammoth` (and their `jszip`, `xmldom`, `@napi-rs/canvas`) | imported by the server bundle, installed in the server image | dependencies of `@pin/extract` only; not installed in the server image; the server build fails if the bundle imports them |
| Parsing of PDF and DOCX bytes | server process, server heap, no time limit | a fresh worker thread per document in a separate container: 256 MB heap, 60 s, 64 MB actual zip inflation, 200 pages, 200,000 characters |
| Failure of a parse | could take the server process down (heap exhaustion, hang) | the thread is terminated; the server receives a fixed refusal code and answers 4xx/5xx; both keep serving |

**What the worker holds.** No secret: no KEK, no anchor key, no provider key, no database URL, no service-account token. Its only credential-shaped value is the SHA-256 of the shared token, which authenticates nothing. It has no volume, a read-only root, runs as uid 1000 with all capabilities dropped, and has no egress (compose `internal` network shared with the app only; Kubernetes NetworkPolicy with empty egress).

| Scenario | Path | Mitigations | Evidence |
|---|---|---|---|
| Parser code execution | Crafted PDF or DOCX exploits pdf.js, mammoth, jszip or xmldom | Runs in the worker container: no secrets to read, no network to exfiltrate over or to reach Postgres, the model or the app's other services; read-only root; non-root; no eval in pdf.js (`isEvalSupported: false`) | `tests/extract-isolation.test.ts` (compose, Helm, Dockerfiles, bundle); `deploy/extract-probe.sh` in CI (live container self-check); IQ-EXTRACT |
| Resource exhaustion | Zip bomb, deep XML, huge page count, slow PDF | Inflation cap on actual bytes, heap limit and timeout per parse thread, page and text caps, bounded concurrency and queue, container memory and PID limits | `tests/extract-malformed.test.ts` |
| Compromised worker lies | A worker answers with false text, extra fields or claims OCR provenance | Strict server-side schema (exact engine and version, no extra fields, size caps); refusal codes mapped to server-owned messages; extraction is data, never authority; reviewers check the retained source (FR-16) | `tests/extract-malformed.test.ts` "a misbehaving worker is untrusted" |
| Silent in-process fallback | A misconfiguration quietly re-enables parsing in the server | No such code path exists; without a worker PDF and DOCX get 503 | `tests/extract-malformed.test.ts` "no worker configured"; build-time bundle check |
| Token misuse | Something on the internal network calls the worker | Bearer token required for every route but `/health`; only the app is on that network; the token only buys parsing | `tests/extract-isolation.test.ts` "serves nothing without the shared token" |

**Residual risk.**

- A worker compromised by one document sees the other documents parsed while it is compromised and can return false text for them; it can also refuse service. Containers are restarted, not reset per document; per-document isolation inside the worker is a fresh thread, not a fresh process.
- The Docling and pandoc sidecars receive raw bytes from the server, and the server parses their JSON answers in-process (bounded, schema-checked). This is data parsing, not document parsing, and stays.
- The worker's self-report (`/v1/facts`, `--self-check`) can be falsified by a compromised worker; the deployment definitions and the CI probe on a fresh container are the controls. Egress is probed against one address (`1.1.1.1:443`); a host firewall that allows some other destination is not detected.
- Compose and Kubernetes isolation depend on the operator keeping the shipped definitions. A NetworkPolicy is only as good as the CNI that enforces it.
- The Mac preview and local development run the worker as a child process of the developer's account: the parsers leave the server process and its environment, but there is no filesystem or network confinement.
- A Rust parser was considered and rejected for now: pdf.js is the reference-quality extractor and is memory-safe JavaScript; the gain comes from removing secrets from the blast radius, which this does.

## 9. Egress gateway and admission tickets (FR-37)

Since 9 November 2026 the deployment topologies put a separate Rust process, `pin-gateway`, between the app and every model provider ([decision record](egress-gateway-decision.md), [ticket spec](admission-tickets.md)). This changes the residual risks above as follows.

| Scenario | Before | With the gateway | Evidence |
|---|---|---|---|
| Compromised npm dependency (Pi, provider SDK, parser) reads the provider key | Key in the server process memory and file system | No provider key in the app container; the gateway holds it | IQ-GATEWAY; `deploy/egress-check.sh`; `tests/egress-gateway.test.ts` |
| Compromised dependency spends money directly | Could call the provider with the key | Cannot reach providers (no route); through the gateway it needs a fresh ticket, which only the admission path signs after a reservation | `deploy/egress-check.sh`; gateway challenge tests (no ticket, replay, expiry) |
| Compromised dependency sends a larger request than reserved | Bounded only by engine code | Gateway refuses a body over the reserved input bound or `max_tokens` above the frozen cap | `a_raised_max_tokens_or_an_oversized_body_is_refused` |
| Provider (or a spoofed response) redirects the client elsewhere | Loop engine: `redirect: 'error'`; Pi: SDK default | Gateway never follows or relays a redirect | `a_redirect_from_the_provider_is_not_followed_or_relayed` |
| Exfiltration to arbitrary hosts from the app | Possible wherever the network allowed | Compose: no outbound NAT on the app's networks; Helm: default-deny with an empty extra-egress list | `deploy/egress-check.sh` (CI `gateway-network`) |
| Bypassing the gateway through the Docker host (the DGX relay on a host address) | Until 16 November 2026 the app's `pin` network gave it a default route to the host, so host listeners such as the relay forwarder on `172.17.0.1:14000` were reachable without a ticket | Compose: the app is on internal networks in gateway mode `isolated` only (no default route, no host address); the relay listens on the `egress` bridge address, reachable from the gateway's network only; `deploy/host-firewall.sh` drops the relay port on every other interface. Helm: default-deny NetworkPolicy, model hosts only via the gateway | `deploy/egress-check.sh` (route and connection probes, live app check) |
| A listed upstream's name resolves to an internal address (loopback, private, link-local or the cloud metadata address), or is rebound later | Server: no address check before 16 November 2026 | Gateway: every connection resolves anew, refuses unless every address fits the upstream's `reach` (`public`, or `private` within its `allowedNetworks`; link-local never) and connects only to the checked addresses, with TLS still verified against the configured name (502 `upstream-address-refused`). The server applies the same table to Registry endpoints it dispatches itself (`endpoint-network.ts`) | `crates/pin-gateway/tests/network.rs`; shared `network-classes-vector.json`; [decision record, section 8](egress-gateway-decision.md#8-upstream-addresses-16-november-2026) |

**What still holds authority.** The ticket key (`PIN_ADMISSION_KEY_FILE`) is in the app container, so code running there with the server's privileges can sign tickets; it cannot read the provider key, reach a provider directly, exceed the per-ticket caps, or reuse a ticket. Moving issuance into a separate process too would close that gap; it is not planned for v0. The gateway is new code in the authority path: it is `#![forbid(unsafe_code)]`, under 1,000 lines, and qualified separately (decision record, section 6).

**Combined topology (10 November 2026).** With sections 8 and 9 and the [anchor witness](trail-anchoring.md#anchor-witness) deployed together, the app container's remaining secrets are the content KEK, its database credentials, the bootstrap password, the admission ticket key and the extraction token; it holds no provider key, no anchor key and no document parser. It has no internet route in compose either, so a compromised dependency in the app can neither read those keys nor send data out directly; it can still read chat content through the KEK and the database, and request work from the three services within their own checks. The price is that every other outbound protocol (SMTP, OIDC, TSA, webhooks) needs an explicit egress path ([runbook](../development/runbook.md#egress-gateway-model-egress-fr-37), "Other outbound traffic").
