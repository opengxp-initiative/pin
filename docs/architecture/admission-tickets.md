# Admission tickets

Status: 9 November 2026, version 1; restart rule and shared body cases added 16 November 2026 (format unchanged). Scope: `packages/runtime-pi/lib/admission-ticket.ts` (format and signing, exported from `@pin/runtime-pi`; the verifier mirrors the gateway's rule for test stand-ins and is exported from `@pin/runtime-pi/testing` only), `apps/server/src/admission-tickets.ts` (issuer), both engines (`stream.ts`, `loop-engine.ts`, `loop-provider.ts`), and the egress gateway that verifies them (`crates/pin-gateway`, [decision record](egress-gateway-decision.md)). Requirements: INV-08, INV-11, INV-12, FR-37.

## 1. Why

The process that talks to model providers should not be the process that holds authority. Today the server process both admits an attempt (budget ledger, policy, Trail) and sends it, with the provider key in memory. An admission ticket separates the two: the server signs a short-lived statement "this one request is admitted" after the budget reservation, the dispatching code attaches it, and a separate egress gateway, which alone holds the provider credentials, forwards only requests that carry a valid ticket and stay inside its caps. A compromised dependency in the app can then not spend money or reach other hosts without a fresh ticket from the admission path.

## 2. When a ticket is issued

One ticket per model attempt, issued inside the engine's `onAttempt` callback, which `modelDispatch` (`model-dispatch.ts`) supplies to every caller (`run-lifecycle.ts`, `qualification-runner.ts`), after every admission step has passed:

1. current policy and membership (`c.auth.model`, `authorize`), the run is still held by this instance, its lease is live;
2. the attempt reserves at least the frozen output cap;
3. for a priced route, `Budget.reserve` has persisted the reservation and its `budget.reserved` Trail event in one transaction; for a free route, the `model.attempt` Trail event is stored;
4. then `c.tickets.issue(...)` signs the ticket and returns it to the engine.

The engines refuse to dispatch an admitted attempt without a ticket (`guard.ts` `admittedTicket`); that attempt settles as `uncertain`, as any admitted attempt that was not cleanly completed. The ticket travels in the HTTP header `pin-admission-ticket`, never in the body or the prompt. The synthetic `test` route sends nothing over the network but still requires the ticket before it produces output, so both engines behave the same on every route.

## 3. Fields (version 1)

All members are required; no other member is allowed.

| Member | Type | Meaning |
|---|---|---|
| `v` | 1 | Format version |
| `kid` | text | Issuer key id: first 16 hex characters of SHA-256 over the SPKI DER of the public key (as for Trail anchor keys) |
| `run` | text | Run id (or qualification run id) |
| `attempt` | text | Attempt id; unique per model call |
| `turn` | integer | Model turn within the run (1 or 2) |
| `reservation` | text or null | Budget reservation id (the attempt id in this ledger) for a priced route; null when the route charges no budget |
| `route` | text | Registry route key |
| `revision` | text | Approved Registry revision id frozen into the run: the model snapshot |
| `provider` | text | Provider profile (`deepseek`, `openai-compatible`) |
| `model` | text | Model id the request body must name |
| `host` | text | Destination host, lower case, with the port when it is not the scheme default |
| `method` | `POST` | HTTP method |
| `path` | text | Exact request path: the route endpoint's path plus `/chat/completions`; no query |
| `maxTokens` | integer | Highest `max_tokens` (and `max_completion_tokens`) the body may ask for: the server's frozen output cap, not the engine's claim |
| `maxBodyBytes` | integer | Largest request body in bytes: the input bound the reservation priced (section 6) |
| `iat`, `exp` | integer | Issued at and expiry, Unix seconds (server UTC clock) |
| `nonce` | text | 16 random bytes, base64url; single use |

Domain: text values are 1–256 printable ASCII characters without `"` or `\`; integers are non-negative safe integers. The issuer refuses to sign anything else, and the verifier refuses to parse it. This keeps RFC 8785 serialisation trivial and identical in every language.

## 4. Encoding and signature

```
pin-at1.<base64url(JCS bytes)>.<base64url(Ed25519 signature over those bytes)>
```

- **Canonical form:** the payload is the RFC 8785 (JCS) serialisation of the fields: members sorted by UTF-16 code units, no whitespace, ECMAScript number form. The TypeScript side takes it from `canonicalJson` in `@pin/core` (introduced by `fix/evidence-canonical-json`, which this branch is based on) through one import line in `admission-ticket.ts`. The ticket's value domain needs no escaping, so any conforming RFC 8785 implementation produces the same bytes.
- **Signature:** pure Ed25519 (RFC 8032) over exactly the payload bytes. Not a JWS: JWS signs `base64url(header).base64url(payload)`, so the signed bytes would not be the canonical JSON.
- **Verification** (`verifyTicket`, and `Verifier::verify` in `crates/pin-gateway/src/ticket.rs`): split, check the prefix and lengths (token at most 4096 characters, signature 64 bytes) → parse the payload and check the exact member set and domain → re-serialise and require byte equality with the payload (`non-canonical` otherwise; one ticket has one encoding) → look up `kid` (`unknown-key`) → verify the signature (`bad-signature`) → time window → (gateway only) issued after the process started → single use.
- **Known-answer vector:** `docs/architecture/admission-ticket-vector.json` holds a synthetic seed, fields, canonical bytes and token. The TypeScript test and the gateway's Rust test both reproduce it byte for byte. Its `requestBodies` list holds request bodies with the refusal both sides must give (section 6); the ticket format itself is unchanged.

## 5. Expiry, clock skew and replay

- **TTL:** the issuer writes `exp = iat + 30 s`. Dispatch follows admission within milliseconds; the TTL only has to cover connection setup, not the streamed response, because the gateway checks the ticket once when the request arrives.
- **Maximum validity:** a verifier refuses `exp - iat > 120 s` or `exp ≤ iat` (`ttl-too-long`), whatever the issuer wrote, so a misconfigured or compromised issuer cannot mint long-lived tickets.
- **Clock skew:** 5 seconds either way. Refused when `now + 5 < iat` (`not-yet-valid`) or `now - 5 ≥ exp` (`expired`). In the compose and Helm topologies issuer and gateway share a host clock or NTP; larger skew is an installation fault, visible as refusals.
- **Replay:** a ticket admits exactly one request. The verifier burns the nonce at the first authenticated presentation (signature and time valid), before the request-binding checks, so a ticket presented with a wrong body is also used up. Nonces are kept until `exp + 5 s`, after which the ticket fails the time check anyway. The cache is bounded (100,000 entries); when full, new tickets are refused (`replay-cache-full`) rather than letting a replay through.
- **Restart.** The cache is per gateway process, so a restart forgets it, and a ticket captured before the restart would otherwise be accepted once more within its validity window (up to 35 s, or 125 s for a ticket at the maximum validity). The gateway therefore refuses every ticket with `iat ≤ start + 5 s` (`issued-before-start`), where `start` is its own process start in Unix seconds. Why that bound is sound: a ticket the previous process accepted was issued before the new process started; the issuer's clock is at most 5 s ahead (the skew bound above) and `iat` is rounded down, so its `iat` is at most `start + 5`. No such ticket passes, whatever the nonce memory has lost. The start time is logged as `firstAcceptedIat` in the gateway's `started` line.
- **Why not persist nonces.** A persistent store would need a writable volume on a gateway that is otherwise read-only and stateless, an fsync per request before forwarding, and its own corruption and clean-up handling, for a window of seconds. The start-time bound needs no state and no new dependency. Persisting (or sharing) nonces is still needed for several replicas behind one address, which the start-time rule does not cover (open item in the decision record).
- **Consequence.** For about six seconds after a gateway (re)start, every ticket is refused, including one minted for a request that was in flight when the gateway stopped; such a request also loses its connection. The engines never retry an attempt and never reuse a ticket: each attempt gets its ticket from `onAttempt` (`admittedTicket` in `guard.ts`), so the refused attempt ends with the gateway's error, which is shaped like a provider error (403, code `issued-before-start`), and the user's next attempt carries a fresh ticket. Nothing in the app needed to change for this. In compose the app starts after the gateway and takes longer than that to become healthy, so a full deploy is not affected; a gateway-only restart is.

## 6. Binding to the request

`checkTicketRequest` (TypeScript) and the gateway enforce, for the request carrying the ticket:

| Check | Refusal |
|---|---|
| Destination host equals `host` (the gateway connects only to its configured origin for that host) | `host-mismatch` |
| Method is `POST` | `method-mismatch` |
| Path equals `path` exactly, no query | `path-mismatch` |
| Body length ≤ `maxBodyBytes` (the gateway reads at most that many bytes plus one) | `body-too-large` |
| Body is a JSON object | `body-not-json` |
| Strict UTF-8 without a byte-order mark, no lone surrogate in any string, and no top-level member name twice (also when one spelling uses an escape such as `\u005f`) | `body-not-json` |
| `model` equals `model` | `model-mismatch` |
| `max_tokens` present, written as an integer 1…`maxTokens`; `max_completion_tokens` absent or within the same bound. A number in another form (`1e1`, `512.0`, `-0`) exceeds; a value that is not a number (text, `null`) is missing | `max-tokens-missing`, `max-tokens-exceeded` |
| `n` absent or written as `1` (`1.0` is refused) | `several-choices` |

After a request passes these checks the gateway alone can still stop it; these codes are not ticket refusals and `checkTicketRequest` never gives them. 403 `host-not-allowed`: the host is not in the gateway's configured upstreams. 403 `reservation-required`: the upstream is priced and the ticket names no reservation. 502 `upstream-address-refused` (since 16 November 2026): the upstream's name resolved, on this connection, to an address outside its configured `reach` (a `public` upstream to a loopback, private, link-local or reserved address; a `private` one to an address outside its `allowedNetworks`, or to a link-local, multicast or unspecified address); nothing was connected or sent ([decision record](egress-gateway-decision.md#8-upstream-addresses-16-november-2026)). 502 `redirect-refused`: the upstream answered 3xx; nothing is followed or relayed. 502 `upstream-unavailable`: resolution, connection, TLS or the exchange failed. The ticket's nonce is used up in every case.

**Why the body is read twice the same way.** The gateway forwards the body as received. JSON parsers disagree on which of two equal member names counts (`JSON.parse` keeps the last, others the first), and on numbers such as `1e1`, so a body could show the check one cap and the provider another. Both checks therefore refuse a repeated top-level name and judge integer caps by how they are written, as serde_json does. `checkTicketRequest` (TypeScript, used for in-process dispatch and the parity tests) reads the raw bytes in `packages/runtime-pi/lib/admission-body.ts`, because `JSON.parse` would hide the repetition; the gateway uses a map visitor that fails on the second name (`binding.rs`). Repeated names inside nested objects are not checked by either side: no cap lives there. The shared cases in `requestBodies` keep the two in step.

**Why caps and not a body digest.** The Pi engine builds the provider payload after admission (`onPayload`), so the server cannot sign a digest of a body that does not yet exist without moving payload construction into the admission path. The caps bind what invariant 11 needs: the reservation prices `inputTokensBound` input tokens and the output cap. `maxBodyBytes` equals `inputTokensBound` (the serialised context in UTF-8 bytes plus 4,096), and UTF-8 bytes never undercount tokens, so a body within the bound cannot bill more input than was reserved; `max_tokens` within `maxTokens` cannot bill more output. A body digest (`bodySha256`) is a possible version 2 once both engines build the body before admission.

## 7. Keys

- **Issuer key:** Ed25519, PEM PKCS#8, from `PIN_ADMISSION_KEY_FILE`, mounted only into the app container. Without the variable the server generates a per-process key: tickets then verify only in-process (tests, Mac preview), and a separate gateway cannot verify them, so `PIN_EGRESS_GATEWAY_URL` requires the key file and startup fails otherwise.
- **Verifier key:** the public key only, mounted into the gateway. The gateway accepts a small set of key ids, which allows rotation: add the new public key to the gateway, switch the app's key, remove the old public key after 35 s.
- The issuer key is distinct from the Trail anchor key: a leak of one must not forge the other.
- Neither key is a provider credential (invariant 8). A ticket carries no secret; it can be logged by id (`attempt`, `nonce`) without harm, although Pin does not log it.

## 8. Where it is tested

| Test | What it shows |
|---|---|
| `packages/runtime-pi/tests/admission-ticket.test.ts` | Known-answer vector; tampered, foreign-key, malformed and non-canonical tickets refused; expiry, skew boundaries, overlong validity, replay and a full cache; every request-binding refusal; the shared `requestBodies` cases and the shared request table (`requests`) |
| `crates/pin-gateway/tests/challenge.rs` `request_bodies_are_judged_like_the_typescript_check_on_the_shared_cases`, `the_shared_request_table_is_judged_as_the_typescript_verifier_judges_it` | The gateway gives the same verdict on every shared body case and on every shared request (destination, method, path, size) |
| `crates/pin-gateway/tests/challenge.rs` `a_restarted_verifier_refuses_every_ticket_its_predecessor_could_have_accepted`, `a_ticket_issued_before_the_gateway_started_is_refused_on_the_wire` | Replay after restart: a ticket accepted before a restart, and one issued up to the skew bound after it, is refused (`issued-before-start`); the first later ticket is accepted once |
| `engine.test.ts` "every dispatched attempt carries a valid ticket…" (both engines) | Each admitted attempt gets a ticket naming its attempt, reservation, turn, cap and body bound; replay and expiry detected |
| `engine.test.ts` "an admitted attempt without a ticket is not dispatched…" (both engines) | No ticket, no dispatch; the attempt settles as `uncertain` |
| `parity.test.ts` HTTP cases | The loopback provider verifies the ticket on every request from both engines (`ticketVerdicts` all `ok`); a replayed ticket, a missing ticket and a raised `max_tokens` are each detected at the receiver |
| `crates/pin-gateway/tests/challenge.rs` | The gateway enforces the same rules on the wire (FR-37) |
| `crates/pin-gateway/tests/network.rs` | Upstream addresses: the shared `network-classes-vector.json` (also run by `tests/endpoint-network.test.ts`), `reach` decisions, and on the wire `upstream-address-refused` for a public upstream resolving to a private address, for a name rebound between two connections and outside a relay's `allowedNetworks` |
| `tests/admission-tickets.test.ts` | End to end through the server: a priced route's request carries a ticket naming the persisted reservation (created before `iat`), the frozen cap and destination; a free route's ticket has no reservation; replay detected |

## Tap response identity

A company-private Registry revision can pin an expected `configuredItemId` in the form `sha256:` plus 64 lowercase hex characters. The gateway passes the upstream `X-Tap-Configured-Item-Id` response header through. Both runtime engines check the header before emitting provider text or accepting tool calls. An absent header on a pinned route, a malformed header or a mismatch stops the attempt. A valid observed ID and any refusal reason travel on the same attempt's settlement in the Trail and exported evidence. The admission record precedes the response, so it cannot attest an observation made later.

Without a pin, an absent header remains compatible with existing private endpoints. An observed ID identifies the configuration the node reports. Independently validate the node and its operating environment before relying on that claim.
