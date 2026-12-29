# Operational logging, HTTP hardening and the worker-queue decision

Logs are operational. They are not the Trail: the Trail is the tamper-evident record of what happened to protected records, and nothing is ever reconstructed from logs.

## Structured logs

The server uses Fastify's built-in pino logger. It writes one JSON object per line to stdout.

| Setting | Meaning |
| --- | --- |
| `PIN_LOG_LEVEL` | `fatal`, `error`, `warn`, `info` (default), `debug`, `trace` or `silent`. |
| `PIN_TRUST_PROXY=1` | Use `X-Forwarded-For` for the client address: the number of reverse-proxy hops in front of Pin (`1` for one proxy), or a comma-separated list of proxy addresses or CIDRs. Set it behind a reverse proxy, otherwise every caller shares the proxy's address in logs and rate limits. Pin never trusts every hop, because the leftmost `X-Forwarded-For` entry is written by the client. |

Every line carries `level`, `time` (ISO 8601), `service` (`pin`) and `msg`. Request lines also carry `reqId`, the same id the API returns as `requestId` in error envelopes, so a support ticket can be matched to log lines.

One access line is written per request (`msg: "request completed"`):

| Field | Content |
| --- | --- |
| `method`, `route` | HTTP method and the route pattern (`/api/v1/runs/:id`), or `unmatched` for unknown paths. Never the raw URL. |
| `status`, `durationMs` | Response status and server time. |
| `workspace`, `actor` | Pseudonymous ids, present only when a credential was verified. No names or emails. |

`/health` is logged at `debug` so probes do not fill the log.

### What is never logged

Request and response bodies, query strings (OIDC `code` and `state`, invite and ticket values), `Authorization` and `Cookie` headers, prompts, model output, document text, and peer addresses. The request serializer emits only method and route. As a second line of defence pino redacts any field named `password`, `proof`, `ticket`, `token`, `secret`, `apiKey`, `scimToken`, `verifier`, `body` or `query`, and the authorization and cookie headers. `tests/operational-logging.test.ts` sends secrets and prompt text through the server and fails if any of it reaches the log output.

Error lines carry `err.type`, `err.message`, `err.code` and `err.stack`, never the payload being processed. Error messages are written by Pin and by Node; do not put content in a new error message.

### Worker lifecycle

At start the server logs `workers started` with the list of running workers (`webhooks`, `command-gate`, `retention-sweep`, `private-chat-sweep`, `trail-anchors`, `notifier`, `email-outbox`, `schedule-worker`; one runner in `apps/server/src/workers.ts` owns their timers, single flight, error logging, tracing and shutdown), and `stopping workers` on shutdown. A tick or background run that throws logs `background task failed` at `error` with a `worker` field and the stack. Before this change those errors were swallowed silently.

## Retention and shipping

- Keep operational logs 30 days by default, matching the backup roll in the [runbook](runbook.md). They hold no content, but they do hold pseudonymous actor ids and timing, so they follow the same short retention. A customer's quality system may require longer; that is a deployment setting, not a Pin setting.
- Pin does not rotate or ship logs itself. Pick one:
  - Docker: the default `json-file` driver with `max-size` and `max-file` caps in `deploy/compose.yml`, or `--log-driver=local`. Cap by size so a noisy day cannot fill the disk.
  - Loki or another aggregator: run Promtail, Grafana Alloy or Vector against the Docker socket or journald and parse each line as JSON. Index on `level`, `service` and `route` only; keep `reqId`, `actor` and `workspace` as unindexed JSON fields to avoid high cardinality.
  - systemd: `journald` already timestamps and rotates; set `MaxRetentionSec=30d`.
- Never ship logs to a third-party SaaS without a processing agreement; they are personal data in the GDPR sense even though they hold ids only.

## OpenTelemetry

Opt-in and off by default. With it off, no OpenTelemetry code runs and nothing is exported. The Trail remains the record of inference; spans are operational only.

| Setting | Meaning |
| --- | --- |
| `PIN_OTEL_ENABLED=1` | Turns tracing on. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | OTLP/HTTP base URL (`/v1/traces` is appended). Required when enabled. Must be http(s) with no embedded credentials. |
| `PIN_OTEL_ALLOWED_HOSTS` | Comma-separated `host` or `host:port` list. The endpoint host must be on it (invariant 12), otherwise the server refuses to start. There is no default entry, and no redirect is followed. |
| `OTEL_EXPORTER_OTLP_HEADERS` | Optional exporter authentication header, read by the exporter from the environment. Treat it as a secret. |
| `OTEL_SERVICE_NAME` | Defaults to `pin`. |

Spans, and the only attributes they carry (a fixed list set in `apps/server/src/telemetry.ts`, never copied from request or model data):

| Span | Attributes |
| --- | --- |
| `<METHOD> <route pattern>` (server) | `http.request.method`, `http.route` (`unmatched` for unknown paths), `http.response.status_code`. Duration is the span duration. |
| `SELECT records`, `INSERT events`, `BEGIN` ... (client) | `db.system.name`. The name is the SQL verb and table only. SQL text, parameters and values are never recorded, and any unrecognised statement is named `other`. |
| `worker.tick <name>` | `pin.worker`. Every worker of the runner: webhooks, command-gate, retention-sweep, private-chat-sweep, trail-anchors, notifier, email-outbox, schedule-worker. |
| `model.attempt` | `pin.model.route` (route id), `pin.model.outcome`, `pin.model.input_tokens`, `pin.model.output_tokens`; the span duration is the attempt latency. |

Never present: prompts, outputs, document text, user names or emails, actor or workspace ids, tokens, URLs and query strings, headers, and any `gen_ai.*` attribute (the GenAI conventions are still unstable and carry content). `tests/telemetry.test.ts` sends prompt text and secrets through the server, captures spans in memory, fails on any leaked value, and fails on any attribute key outside the list above.

Dependencies: `@opentelemetry/api`, `sdk-trace-node` and `exporter-trace-otlp-http` (all Apache-2.0, pinned; transitive packages are SDK internals plus `protobufjs`, BSD-3-Clause). There is no auto-instrumentation: Pin wraps its own Fastify hooks, pool `query` calls and worker ticks, and no Node module is patched. Add the packages to the SBOM. If you run an OpenTelemetry Collector, put it on the allowlisted host and let it do any further routing.

## Security headers

`@fastify/helmet` sets, on every response:

- `Content-Security-Policy`: `default-src 'self'`, `script-src 'self'` (no inline scripts; the Vite build emits one module script), `style-src 'self' 'unsafe-inline'` (React sets style attributes), `img-src 'self' data:`, `font-src 'self'`, `connect-src 'self'`, `object-src 'none'`, `base-uri 'self'`, `form-action 'self'`, `frame-ancestors 'none'`.
- `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, `Cross-Origin-Resource-Policy: same-origin`.
- `Cross-Origin-Opener-Policy: same-origin-allow-popups`, because the OIDC popup flow keeps `window.opener` across the identity provider.
- `Strict-Transport-Security` only when `PIN_HSTS=1` (one year, includeSubDomains). Set it when the service is reached over TLS. It is off by default so a private HTTP preview does not pin itself.
- `Cache-Control: no-store` (added by Pin).

The Tauri webview serves its own pages under the CSP in `apps/desktop/src-tauri/tauri.conf.json` and calls this server with `fetch`, so these headers do not restrict it.

## Rate limiting

`@fastify/rate-limit` with a Postgres store replaces the three in-memory limiters (API, login and OIDC). Counters live in the UNLOGGED table `rate_limits` (migration 0012) and the database clock decides when a window ends, so every replica sees the same counts. A hit is one upsert statement. A crash of Postgres clears the table, which only resets windows. Keys are SHA-256 digests; addresses and credentials are not stored in clear. If the store fails the limiter fails open for that request, because every route needs the same database anyway.

| Tier | Routes | Key | Env (per minute) | Default |
| --- | --- | --- | --- | --- |
| auth | `/api/v1/auth/login`, `/api/v1/auth/oidc/*`, `/api/v1/auth/step-up/*` | client address | `PIN_RATE_AUTH_PER_MINUTE` | 30 |
| scim | `/api/v1/scim/*`, `/v1/scim/*` (no SCIM routes exist yet) | credential | `PIN_RATE_SCIM_PER_MINUTE` | 60 |
| api | every other `/api/v1` and `/v1` route, including unknown paths | credential, else address | `PIN_RATE_API_PER_MINUTE` | 600 |
| ceiling | all non-auth API requests | client address | `PIN_RATE_IP_PER_MINUTE` | 1500 |

The ceiling stops an attacker rotating invalid bearer tokens to get a fresh credential bucket each time. Set it above the number of users sharing one office address. Over the limit the server returns 429 with the standard envelope (`error`, `code: "PIN_429"`, `requestId`) and a `Retry-After` header. Health and static files are not limited.

Known gaps: password and passkey proofs submitted to ordinary routes for fresh authentication share the credential tier (600 per minute); a per-user failed-proof lockout belongs with the fresh-authentication work. The table is pruned opportunistically by whichever replica hits it, not by a scheduled job.

## Decision: keep the in-process workers, do not adopt pg-boss or Graphile Worker now

The webhook, notifier, email outbox, schedule, retention and command-gate workers each poll on a timer and claim work inside a Postgres transaction. The notifier and webhooks take `pg_advisory_xact_lock`, the retention sweep takes `pg_try_advisory_xact_lock`, the schedule worker claims a firing slot under an advisory lock and records the claim with a unique firing key, and the email and webhook deliveries are claimed under a lease (`SELECT … FOR UPDATE SKIP LOCKED`, `claimedBy`, `leaseUntil`; see [high availability](../architecture/high-availability.md)).

Reasons to defer:

1. **Multi-replica safety already holds.** Every claim is a transaction on the same database, which is the property pg-boss and Graphile Worker also rely on (`SKIP LOCKED`). Moving would trade one correct mechanism for another.
2. **Exactly-once does not improve.** Both libraries are at-least-once. Pin's guarantees come from its own keys: schedule fire keys, delivery ids and the Trail append inside the claiming transaction. Those would have to stay, so a library would add a second claim layer on top of the first.
3. **The runtime never runs DDL.** Both libraries create and migrate their own schema at start-up (`pgboss`, `graphile_worker`). That violates the migration model (checksummed files, `pin_app` has no DDL rights). Adopting one means vendoring its SQL into numbered migrations and pinning to it, which is a larger and riskier change than this slice.
4. **State lives in protected records.** Deliveries, outbox rows and schedule heads are Pin records with workspace scope, content encryption and retention. A queue table would duplicate that state and need its own retention and erasure handling.
5. **Dependency cost.** Each adds a runtime dependency with its own supply-chain footprint to a product that is answering supplier assessments.

What the review's concern really found was observability, now addressed: failures are logged with a stack, and lifecycle is logged.

While reading the workers one multi-replica defect turned up and is fixed: the loser of a webhook claim race threw `Delivery already dispatched` (409), which aborted the rest of that tick. A lost claim is now a quiet skip. The webhook tick still lists every delivery and loops serially; that is fine for the demo volume. Revisit a queue library when we need per-job retries with backoff across many job types, fan-out beyond a few hundred deliveries a minute, or a worker pool separate from the API processes.
