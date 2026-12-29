# Pin as a governed MCP server

Status: built (requirement FR-31). Code: `apps/server/src/mcp-routes.ts`, `mcp-tools.ts`, `mcp-settings.ts`.

## Scope

- Pin is an MCP **server** only. It has a fixed, Pin-defined tool list. It never acts as an MCP client and never discovers or connects to other MCP servers (no ambient tool discovery; invariant 10).
- Endpoint: `POST /mcp`, Streamable HTTP, **stateless**: no session ids, one server instance per request, JSON responses (no event stream). `GET` and `DELETE` return 405. It runs on Pin's own Fastify server behind the same rate limiter (API tier, keyed by credential), logging redaction (bodies and authorization are redacted) and security headers.
- Library: `@modelcontextprotocol/sdk` 1.32.0, pinned exactly (MIT on npm; the leverage note says Apache-2.0 for newer contributions). It implements spec revisions up to **2025-11-25**. The 2026-07-28 stateless revision named in the review is not in this SDK line: Pin already behaves statelessly, so moving to it later needs only an SDK upgrade, and the v2 split packages made breaking changes at 2.3.0, so we stay on v1 until it is reviewed.

## Switch

Off in every workspace. An administrator turns it on with `POST /api/v1/admin/mcp` (reason, fresh authentication, Trail events `mcp.enabled` / `mcp.disabled`), or in Administration, "MCP server", through `AdminConfirm`. The record kind is `mcp-settings` (data dictionary). Disabled means every `/mcp` request returns 403.

## Authentication and authorisation

Per request, exactly as the REST routes:

1. Bearer token only. A cookie, or a request carrying a browser `Origin` header, is refused (no cookie auth on `/mcp`; this also removes the DNS-rebinding and CSRF routes the spec warns about).
2. The credential must be an **API key** (an app acting as itself) or a **delegation** (an app acting for a user). Human sessions are refused even though they hold the scope.
3. New scope `mcp:tools` (not human-only, so it can go on keys and delegations; granted to existing members once by backfill so delegations work). `Auth.actor` already intersects user, client and delegation scopes and re-checks revocation on every request.
4. Each tool needs its own scope as well: `runs:read` for `source_search`, `list_runs`, `read_run`; `runs:write` for `start_run`. The list returned by `tools/list` depends only on those scopes; each call re-checks its scope.
5. The workspace must have MCP enabled.

Workspace isolation comes from the store (every read is workspace-scoped) plus the same checks as the REST routes (`canOpenRun`, workspace equality).

### OAuth authorization model of the MCP spec

Not implemented. The spec's HTTP authorization makes the server an OAuth 2.1 resource server with RFC 9728 protected-resource metadata, RFC 8707 audience binding and an authorization server issuing tokens to dynamically registered clients. Pin has no OAuth authorization server: delegations are created by a signed-in human for a pre-registered API client and carry a one-hour lifetime and explicit scopes. They do not map onto the authorization-code + PKCE + dynamic client registration flow without building an authorization server (which would be a second authority to qualify). The gap: MCP clients that only support the OAuth discovery flow cannot connect; clients that accept a static bearer token (most server-side and enterprise clients) can. Revisit if the Pin OIDC work grows an authorization-server role; the audience (this server's URL) and `mcp:tools` scope would then be the token claims.

## Tools

| Tool | Scope | Effect |
| --- | --- | --- |
| `source_search` | runs:read (+ policy tool `documents.read`) | Ranked chunks with `pin-source:` citations from retained sources of runs the caller may open. Text capped at 1,500 characters per chunk, at most 10 hits. |
| `list_runs` | runs:read | The caller's own runs, newest first, with status and a 160-character input excerpt. At most 50. |
| `read_run` | runs:read | Status, input and output of a run, only where `canOpenRun` allows; output capped at 20,000 characters and flagged `truncated`. A non-owner read records `run.inspected`. |
| `start_run` | runs:write | Starts a run on an **approved agent** (`agentId`) or the `general` chat preset. It is the same code as `POST /agents/:id/runs` and `POST /runs`: policy, route decision, budget precheck, privacy screening (a block leaves no run), change control and the Trail. Input at most 8,000 characters. The run executes asynchronously; poll `read_run`. |

Schemas are fixed zod shapes with length limits. Every call writes `mcp.tool.called` (tool, `clientId`, credential kind, delegation id, outcome, and for refusals the reason). Query text is never stored, only its digest. Errors below 500 return their message as a tool error; others return a generic message and are logged.

### Deliberately not exposed

Approving or deciding gates and proposals, writing or executing commands, file or folder access, device pairing, policy, model registry, budget, identity, key and delegation management, administration, evidence export, Trail reading, agent proposal, and controlled (documents/apps) runs with use cases. Presets other than `general` are not offered because they need a use case binding. None of these will be added as MCP tools without a new requirement and review; "approve" and "write" tools in particular must stay human-session only (the scopes `gates:decide`, `agents:propose` are already human-only).

## Threat model

- **Prompt injection through tool results.** Run output and source text are user, document or model content and may contain instructions. Every result carries a `notice` that it is untrusted data, content is bounded, and, more importantly, no tool can approve, write, decide or change governance, so an injected instruction can at worst start another bounded run (still subject to budget and privacy screening) or read what the same credential could already read. Integrators must not give an agent loop both Pin's `start_run` and unattended side-effecting tools without their own confirmation.
- **Over-reach by credential.** Scope intersection, per-request revalidation, delegation expiry (1 hour) and revocation apply immediately; a revoked key fails on its next request.
- **Cross-workspace access.** Denied by workspace-scoped reads; tested.
- **Cost.** `start_run` passes the budget ledger; the rate limiter applies per credential and per address.
- **Browser attack.** No cookies, no `Origin`, bearer only; no CORS allowance is added for `/mcp`.
- **Confused deputy.** A delegated token acts as its user only within the delegation's scopes; the Trail event names both the client and the delegation.
- **Availability.** Stateless, one short-lived server per request; no sessions to exhaust.
- **Residual.** A tool result sent to a third-party model leaves Pin's boundary: the integrator is responsible for where the result goes. Privacy screening applies to text entering Pin (`start_run`), not to what a client does with results. Run output of controlled runs is readable by an API key only if the key owns the run.

## Tests

`tests/mcp.test.ts` uses the SDK client against a live server: disabled by default, administrator confirmation, exact tool list (no governance tools), missing scope, cookie, human session and browser origin denied, delegation, cross-workspace denial, privacy block, budget refusal, Trail events and no query text in the Trail.
