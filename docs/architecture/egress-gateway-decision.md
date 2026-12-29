# Egress gateway: Envoy or a small Rust process

Status: decided 9 November 2026 (Job J8 of `pin-rust-assessment.md`, section 3.3 (c)). Requirement: FR-37, with INV-08, INV-11 and INV-12. Ticket format: [admission tickets](admission-tickets.md).

## 1. Question

The process that runs third-party code (Pi, provider SDKs, parsers) should not hold provider keys and should not be able to reach model providers. A separate gateway holds the keys, is the only process with model egress, and forwards only requests that carry a valid admission ticket. The question was which gateway to build: Envoy configured for the job, or a small purpose-built Rust process on `hyper`/`rustls`/`tokio`.

## 2. What the gateway must do

| Requirement | Why |
|---|---|
| Verify an Ed25519 signature over the RFC 8785 bytes of the ticket (not a JWS) | The ticket format is fixed by J7 and shared with the TypeScript verifier |
| Single use: refuse a replayed nonce | A captured ticket must not buy a second request |
| Destination, method and exact path from the ticket; an upstream allow-list | Invariant 12 |
| Body cap, `model` and `max_tokens` ≤ the ticket's caps (parse the JSON body) | Invariant 11: the request cannot cost more than the reservation priced |
| Inject the provider credential; drop the client's `authorization` and other headers | Invariant 8 |
| Never follow or relay a redirect | Invariant 12 |
| Stream the response (server-sent events) without buffering | Both engines stream |

## 3. Evidence

Measured on 9 November 2026 unless marked [I] (informed estimate, not measured here).

| Criterion | Envoy (`jwt_authn` or `ext_authz`, credential injection) | Rust gateway (`crates/pin-gateway`, built for this spike) |
|---|---|---|
| Image size | `envoyproxy/envoy:distroless-v1.40.2`: 44.0 MB (amd64) / 42.9 MB (arm64) compressed; `contrib-distroless`: 65.5 / 62.7 MB (Docker Hub API) | 3.22 MB image (`scratch` + one static musl binary, aarch64); macOS arm64 release binary 1.75 MB |
| Licence set | Envoy is Apache-2.0, but its distroless base ships glibc (LGPL-2.1) and the binary links it dynamically; the bundled C/C++ tree (BoringSSL, LuaJIT, V8 for Wasm, protobuf, ...) needs its own review [I] | `cargo-deny`: Apache-2.0, MIT, BSD-3-Clause, ISC, plus Unicode-3.0 for `unicode-ident` (a build-time proc-macro dependency, not linked into the binary). No MPL, GPL or LGPL; no OpenSSL. Static musl libc is MIT |
| Ticket signature | `jwt_authn` verifies JWS (EdDSA is supported [I]); the J7 ticket is not a JWS, so either the format changes to JWS (signature no longer over the canonical JSON) or an `ext_authz` service or Wasm filter does the verification | Native: `ring` Ed25519 over the exact payload bytes, canonical-form check, shared known-answer vector with the TypeScript side |
| Single use | Not in `jwt_authn` (no `jti` replay cache) [I]; needs `ext_authz` or a Wasm filter with shared state | In-process nonce cache, bounded, refuses when full |
| Body cap and `max_tokens` | Request body size limits exist; checking JSON fields needs a Lua filter (no JSON library in Envoy's Lua) or proxy-wasm (which would itself be Rust or C++) or `ext_authz` with body buffering [I] | Native: bounded body read (`Limited`), `serde_json` field checks |
| Credential injection | `credential_injector` filter with SDS secrets, marked alpha upstream [I], or a static header from a mounted secret | Native: `Authorization: Bearer` from a file read at start-up, marked sensitive |
| Redirects | Not followed by default (`internal_redirect_policy` off) [I]; a 3xx is passed through to the client unless rewritten | Never followed; a 3xx becomes 502 `redirect-refused` and `location` is never relayed (challenge test) |
| Streaming | Native | Native: the upstream body is passed through frame by frame (challenge test holds the second event back and sees the first arrive) |
| Qualification surface (what a QA reviewer must read) | Envoy itself is a large C++ code base (well over 1M lines [I]), trusted as a vendor component; plus the bootstrap YAML, filter chain, Lua or Wasm code, and in practice an `ext_authz` service | 967 lines of Rust (`ticket.rs` 266, `proxy.rs` 256, `config.rs` 170, `upstream.rs` 116, `binding.rs` 75, `main.rs` 45, `lib.rs` 39; tests another 713) plus 49 crates in the locked graph (including build dependencies), each from crates.io with permissive licences; `#![forbid(unsafe_code)]` in the crate |
| Reproducible build | Envoy builds with Bazel and a large toolchain; reproducing an upstream release image is not practical for Pin [I]; Pin would pin the upstream image by digest instead | Two `--no-cache` image builds in the pinned `rust:1.96.1-alpine3.24` image gave the identical binary digest (`28cafd38…968b4b`); two macOS builds in different target directories also matched. CI repeats this on two runners |
| Operational complexity | One more container with a large configuration surface (listeners, clusters, filters, admin interface to disable) and, realistically, a second container for `ext_authz` | One container, one JSON configuration file (listen address, ticket public keys, upstream allow-list, CA file), a `/healthz` endpoint, one log line per request |

## 4. Decision

**Build the gateway in Rust.** Envoy would not remove the custom code: the ticket format, single use and the `max_tokens` check each need code next to Envoy (an `ext_authz` service or a Wasm filter), so Pin would qualify Envoy *and* that code. The Rust process is the whole boundary in under 1,000 lines a reviewer can read, a 3 MB image with a permissive-only licence set and no libc beyond musl, and a build that reproduces bit for bit. That also matches the founders' preference for small, separately qualified Rust boundary processes (assessment section 4.4) and the direction of the community (`hyper`/`rustls` are the standard Rust HTTP and TLS stack). Had a ready-made gateway enforced the ticket rules without extra code, the decision would have gone the other way.

Costs accepted: a second language in the authority path (a reviewer who reads Rust must review this crate; assessment section 5), and maintenance of the dependency graph (`cargo-deny`, RustSec audit, SBOM in CI).

## 5. What v0 enforces

`crates/pin-gateway`, compose service `gateway`, Helm templates `gateway.yaml` and the gateway NetworkPolicy.

1. **Request target names the destination.** The app sends `POST http://gateway:8480/<host><path>`; the gateway connects only to the origin configured for that host, never to anything derived from the request.
2. **Ticket:** present, well formed, canonical, signed by a trusted key id, within its validity window (±5 s skew, at most 120 s), issued after this process started (`iat > start + 5 s`, so a restart cannot reopen a replay window; [admission tickets](admission-tickets.md#5-expiry-clock-skew-and-replay)), not seen before (nonce burned at the first authenticated presentation).
3. **Binding:** the target host equals the ticket host and is on the allow-list (`host-mismatch`, `host-not-allowed`); method and exact path match, no query (`method-mismatch`, `path-mismatch`); the body is at most `maxBodyBytes` (413), is a JSON object, names the ticket's model, and carries `max_tokens` (and any `max_completion_tokens`) within `maxTokens`; `n` absent or 1; for upstreams marked `requireReservation` (priced hosted routes) the ticket must name a reservation.
4. **Forwarding:** a fresh header set (host, content type and length, `accept`, a fixed user agent, and the injected `Authorization`); nothing else from the app reaches the provider, including the ticket. TLS with rustls (ring provider) against the operator's CA file only; plain HTTP is allowed only for upstreams configured as such (the private DGX relay). Since 16 November 2026 each connection resolves the origin's name anew, refuses unless every address fits the upstream's `reach` (`public`, or `private` with `allowedNetworks`), and connects only to those checked addresses (502 `upstream-address-refused`; [section 8](#8-upstream-addresses-16-november-2026)).
5. **Response:** streamed through; hop-by-hop headers, `location` and `set-cookie` removed; any 3xx becomes 502 `redirect-refused`.
6. **No secrets in output:** logs carry run, attempt, route, host and the verdict only; `/healthz` returns the trusted key ids only.

Not in v0 (open items, section 7): mTLS between app and gateway, a shared nonce store for several gateway replicas, usage reporting back to the server, an idle timeout for long streams, fuzz targets and a mutation floor.

## 6. How it is verified

| Evidence | Where |
|---|---|
| Challenge tests: no ticket, wrong or unlisted host, raised `max_tokens`, oversized body, other model, redirect not followed, replay, replay after a restart, expiry, not-yet-valid, overlong validity, foreign key, forged signature, missing reservation; the shared request-body cases (repeated names, number forms) with the same verdict as the TypeScript check; credential injected and client headers dropped; streaming | `crates/pin-gateway/tests/challenge.rs` (`/// @req FR-37 …`) |
| Shared known-answer vector: the Rust verifier and signer reproduce the TypeScript token byte for byte | `the_rust_verifier_reproduces_the_shared_known_answer_vector` |
| Startup refuses unusable configuration; the credential never appears in descriptions | `crates/pin-gateway/tests/config.rs` |
| Upstream addresses: shared classification vector with the server, `reach` decisions, and on the wire a public upstream resolving to a private address, a name rebound between two connections and a relay outside its `allowedNetworks` are refused before connecting | `crates/pin-gateway/tests/network.rs`; `docs/architecture/network-classes-vector.json` (also run by `tests/endpoint-network.test.ts`); `deploy/egress-check.sh` (the relay address is in the relay's `allowedNetworks`) |
| The server in gateway mode reads no provider key, dispatches only to `<gateway>/<host><path>` with a valid ticket; IQ-GATEWAY logic | `tests/egress-gateway.test.ts` |
| The app's networks are internal and `isolated`: no default route, no route to the Docker host's addresses (docker0, the DGX relay) and no connection to a model host; the gateway's networks reach the model hosts and have the relay address on-link (controls); on a live host the app container reaches the gateway and, with the relay up, the forwarder's network cannot reach the relay | `deploy/egress-check.sh` (CI job `gateway-network`, and after every private deploy) |
| IQ on an installation: the gateway trusts the app's ticket key, the app holds no provider credential, and the app cannot open a connection to any approved model host | IQ-GATEWAY in [IQ/OQ](../qualification/iq-oq.md) |
| Reproducible build on two runners | CI job `rust-pin-gateway` (`rust-crate.yml`: release build by two independent x86_64 builders, digest comparison) |
| Licences, bans, sources, RustSec, SBOM | CI jobs `rust-pin-gateway` (cargo-deny, SBOM) and `dependency-scan`; the workspace `deny.toml` |

Local results on 9 November 2026: 12 Rust tests pass (`cargo test --locked`), `cargo clippy -D warnings` and `cargo fmt --check` clean, `cargo deny check` clean (advisories, bans, licences, sources); the compose negative test passed in a local Docker VM (app networks could not reach `api.deepseek.com:443` or `1.1.1.1:443`, gateway networks could); the gateway container started from `scratch`, refused an unticketed request (403) and forwarded one ticketed synthetic request over TLS to `api.deepseek.com` with a throwaway key (the provider answered 401; nothing was billed).

## 7. Open items

- **Replicas:** the nonce cache is per process, so the chart runs one gateway replica. Several replicas need a shared store (Postgres or Redis) or sticky routing by ticket.
- **mTLS app→gateway:** the hop is on an internal network (compose) or restricted by NetworkPolicy (Helm) but is plain HTTP; the ticket is the authorisation, not the connection.
- **Usage feedback:** the gateway does not report bytes or usage to the server; settlement still comes from the engine's view of the stream.
- **Stream limits:** connect and response-header timeouts exist; there is no idle or total-duration limit on a streamed response yet.
- **Fuzzing and mutation:** fuzz targets for the ticket parser and body checks, and a `cargo-mutants` floor (assessment section 4.4), are not yet in CI.
- **Host addresses (closed 16 November 2026).** Review finding: the app's `pin` network was not internal (only its outbound NAT was off), so the app had a default route to the Docker host and could open connections to host addresses, including the DGX relay on `172.17.0.1:14000`, without a ticket. The app is now on internal networks in gateway mode `isolated` only (Docker Engine 28+), published through a TCP forwarder (`ingress`); the relay listens on the `egress` bridge address, which only the gateway's network has on-link; `deploy/host-firewall.sh` adds the host `INPUT` rules Docker does not provide. Residual: those `INPUT` rules are host configuration, outside Docker; they matter for the forwarder, not for the app.
- **Other egress from the app:** in compose the app now has no outbound internet at all, so SMTP, OIDC, TSA, KMS and webhooks to external hosts need an explicit path (a host-level allow-list or a second proxy) before they are enabled there. In Helm, `networkPolicy.appEgressExtra` is now empty by default and must list those destinations.
- **Unicode-3.0:** `unicode-ident` (build-time only) carries it next to MIT/Apache-2.0; `deny.toml` allows it. Confirm with the founders or replace.

## 8. Upstream addresses (16 November 2026)

Review note: "the Rust gateway is the enforcing component in production and needs the same CIDR table, resolution and address pinning" as the server's new check for company-hosted endpoints (`apps/server/src/endpoint-network.ts`). Owner's decision: close it in the gateway if, and only as far as, it applies to how the gateway works.

**How the gateway chooses where to connect.** From a static allow-list only: `upstreams` in its JSON configuration (compose: `deploy/gateway/gateway.json`, mounted read-only; Helm: the ConfigMap rendered from `gateway.upstreams`), read once at start. The ticket's `host` and the request target must both equal a listed `host`; the connection then goes to that entry's `origin` (name and port from the configuration), with a fresh request whose `Host` header also comes from the configuration. Only the operator changes the list (edit, restart). An administrator who registers a company-hosted endpoint in the Registry at runtime does not change it: the tickets for that route name its host, and the gateway answers `host-not-allowed` until the operator lists it. Because the app holds the ticket key, a compromised app can sign any ticket, but only for listed hosts.

**What it resolved, before this change.** `TcpStream::connect((name, port))` per request (no pooling, no retries): tokio's blocking `getaddrinfo`, in the static musl image musl's resolver (`/etc/hosts`, then DNS from `/etc/resolv.conf`: Docker's embedded DNS in compose, cluster DNS in Kubernetes). It tried the answers in order and connected to the first that accepted; no address was checked.

| Upstream | Resolved | TLS |
|---|---|---|
| Public provider API (`api.deepseek.com`, https) | Per request, through DNS | Yes: rustls verifies the certificate against the configured name with the operator's CA bundle; nothing (request, body, credential) is sent before that handshake succeeds |
| DGX relay (`host.docker.internal:14000`, http) | Per request, but from `/etc/hosts` (compose `extra_hosts`, `PIN_RELAY_ADDRESS`, default `10.213.240.1`), so DNS never answers for it | No (plain HTTP on the `egress` bridge; `deploy/host-firewall.sh` accepts the port from that bridge only) |
| Company-hosted endpoint registered in the Registry | Never through the gateway unless the operator lists it; then like one of the rows above, with whatever DNS answers for its name | As configured (`https` verified, `http` not) |

**Threats at the gateway.**

| Threat | Before this change | Why |
|---|---|---|
| (a) A listed upstream's name later resolves to loopback, a private or link-local address (the gateway's host, `169.254.169.254`, internal services) | **Real, in part. Fixed.** | The gateway connected wherever the resolver pointed. For an https upstream the TLS check limited this to a TCP connection and a TLS ClientHello on the configured port (a probe, no data). For an http upstream named through DNS (a company model server added by an operator, the documented Helm path) the DNS answer decided where the request body and any configured credential went, and the reply streamed back to the app. Compose's `egress` bridge has outbound NAT to every address, including the host's and a cloud metadata address; Helm's default NetworkPolicy excepts RFC 1918 and link-local but not 100.64.0.0/10, and an operator who adds a company CIDR opens that range for every upstream |
| (b) A ticket or request makes the gateway connect outside its allow-list | Not possible | The connection target comes from the configuration only; an unlisted host is `host-not-allowed`; the path cannot change the authority of the already-chosen connection (`a_wrong_or_unlisted_host_is_refused`) |
| (c) The address changes between check and connect | Not applicable before (no check); prevented now | The new check resolves once per connection and connects only to the addresses it checked; there is no second lookup. Each connection resolves anew (no pooling, so no cache to go stale) |
| (d) Redirects followed to another host | Not possible | hyper's client connection has no redirect logic at all, so there is no setting to switch; any 3xx becomes 502 `redirect-refused`, `location` is never relayed, and a `followRedirects` key fails startup (`a_redirect_from_the_provider_is_not_followed_or_relayed`, `config.rs`) |
| (e) IPv6 or IPv4-mapped spellings bypass a textual comparison | Not possible before (host names are compared exactly; another spelling is simply not listed); handled in the new check | The check works on parsed `IpAddr` values; `::ffff:a.b.c.d` is judged as the IPv4 address, the whole NAT64 prefix is non-public, and an IPv4-mapped entry in `allowedNetworks` is refused at startup |

**What was built** (`crates/pin-gateway/src/network.rs`, `upstream.rs`). One classification table with the server's ranges (loopback; "this network" and `::`; RFC 1918, 100.64.0.0/10 and fc00::/7; 169.254.0.0/16 and fe80::/10; multicast; documentation, benchmarking, NAT64, discard, site-local and reserved), shared with the server through `docs/architecture/network-classes-vector.json`, which both test suites read. Each upstream declares `reach`: `public` (the default; every resolved address must be public) or `private` with `allowedNetworks` (every address inside a listed CIDR; link-local, multicast and unspecified addresses are refused even when listed, so neither metadata nor the gateway's own loopback is reachable by accident). The check runs on the addresses the gateway itself resolved for this connection, and the connection is made to one of those addresses only; TLS still verifies against the configured name. A refusal is logged as `upstream-address-refused` with the name and the offending address and answered with 502 and the same code. The compose configuration declares `api.deepseek.com` `public` and the relay `private` with `10.213.240.1/32`; `deploy/egress-check.sh` fails if the relay address in compose is not in that list. Not built: a DNS cache (not needed: one connection per request), a custom resolver (the system one is checked instead), registration-time checks (the gateway has no runtime registration).

**What would make more of the note apply.**

- Upstreams taken at runtime from the Registry or the ticket instead of the operator's list: then the gateway would also need the server's registration-time rules (`hosted` → public, `test` → loopback) per route, and the allow-list would no longer bound the destinations.
- An IPv6-only host with DNS64/NAT64: both tables treat all of `64:ff9b::/96` as non-public, so a public provider reached through NAT64 would be refused; classifying the embedded IPv4 address would then be needed on both sides. 6to4 (`2002::/16`) and Teredo (`2001::/32`) are not decoded by either side; nothing in the deployments routes them.
- A resolver that returns "fake IP" answers (some VPN clients answer from 198.18.0.0/15): public upstreams are refused there by design.

