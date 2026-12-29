# Trail anchoring and database-level auditing

Status: built 4 October 2026 (migration `0014_trail_anchors.sql`); anchor witness v0 added 9 November 2026 (FR-36, [Anchor witness](#anchor-witness)); attested bundles (format v2) 16 November 2026 ([Attestations](#attestations-evidence-and-iqoq-bundles-format-v2)). Answers review priority 3 ("what stops the database owner rewriting history and recomputing hashes?") and secondary item 6 (global append lock).

## What the hash chain did and did not protect

Each workspace has its own hash chain: `pin_append_event` reads the prior hash `WHERE workspace = p_workspace`, so the chain is per workspace, not per tenant (workspace ids are unique across tenants). The runtime role `pin_app` cannot insert, update, delete or truncate `events` except through that function. Before this change, the database owner could still `UPDATE events` and recompute every later hash. The result was a self-consistent chain that `restore-check.sh` and evidence verification would have accepted, because both trusted the same database.

Two further limits remain, and anchoring does not remove them:

- `pin_append_event` accepts any actor, type and payload from the runtime role. The application is trusted for *content* at write time. Anchors protect against *later* rewrites. They do not protect against a compromised application writing false events.
- Events written after the latest anchor can still be rewritten undetectably until the next anchor. The window is the anchor interval (default one hour). Every evidence export also anchors its own committed export event, which directly follows its checkpoint, and so shortens the window for anything that has been exported.

## Design

| Piece | Where | Purpose |
|---|---|---|
| UPDATE guard | `0014`: `pin_events_no_update` trigger | Refuses `UPDATE events` for every role, including the owner, matching the existing DELETE and TRUNCATE guards. A superuser can still disable triggers. Anchors and pgaudit cover that case. |
| Anchor statement | `trail-chain.ts` | `{v, type: "pin.trail-anchor", workspace, tenant, seq, hash, anchoredAt, trigger, keyId}` as RFC 8785 canonical JSON, kept as the exact string that was signed. The witness (`pin-chain`) writes the same canonical text for the same fields. The signature covers those bytes, so a verifier never re-serialises the statement. |
| Signing key | Anchor witness (`crates/pin-witness`); `PIN_ANCHOR_WITNESS_URL` in the app | Ed25519 key held only by the witness container (`secrets/witness-key` on the VPS, created by `deploy-private.sh` and never transferred). The app and the database never hold it. `keyId` is the first 16 hex digits of SHA-256 of the DER public key. The in-process signer (`PIN_ANCHOR_KEY_FILE` with `PIN_ANCHOR_LOCAL_SIGNER=1`) is for tests and development only and is refused under `NODE_ENV=production`. |
| Export file | `PIN_ANCHOR_DIR/anchors.jsonl` (`anchors` volume) | The authoritative, append-only copy, held outside the database volume. It is written before the database row, so a crash can leave only a harmless export-only anchor. `anchor-key-<keyId>.pub` sits beside it. |
| Database copy | `trail_anchors` | Kept for queries. The runtime may only `SELECT` and `INSERT`. UPDATE, DELETE and TRUNCATE are refused by trigger for all roles. |
| Schedule | `TrailAnchors.start()` | Every `PIN_ANCHOR_INTERVAL_MS` (default 3,600,000; `0` turns the schedule off). It skips a head that is already anchored, and session advisory lock 710006 keeps it to one instance. |
| On demand | `POST /api/v1/admin/trail/anchors` | Requires an administrator session (full administrator or the `quality` area, since 16 November 2026), a reason and fresh authentication (`adminWriter`). It writes `trail.anchor-requested` first, so the new anchor covers the request. It is limited to one per minute per workspace to bound TSA traffic. |
| Evidence | `GET /runs/:id/evidence` | Under the chain lock it builds the manifest (format v2) around the committed head (`checkpoint`) and appends `evidence.exported` naming the manifest digest. After that commit, the signer signs exactly that event (`trigger: evidence-export`, no TSA call), and the bundle carries both as `attestation`. See [Attestations](#attestations-evidence-and-iqoq-bundles-format-v2). |
| Continuity | `TrailAnchors.requireExtends`, then the witness | Before asking for a signature, the app checks that the chain from the latest validly signed anchor onwards still links and still has the anchored hash. The witness then checks the same against its own record, which the app cannot change. A rewritten history is refused (HTTP 409, error logged), so the key never endorses it. |
| Verification | `GET /api/v1/admin/trail/verify`, `POST /evidence/verify` | The server recomputes the whole workspace chain and checks every anchor that verifies with its key (from both the export file and the database copy). It reports database anchors that are missing from the export. Evidence verification additionally checks the bundle's attestation (format v2) or that `manifest.anchor` signs the checkpoint (v1), and recomputes `manifestDigest` as SHA-256 over the RFC 8785 canonical JSON of the manifest (the manifest declares `digestScheme: "jcs-sha256"`; any other or missing scheme is refused), so a bundle that was re-serialised or re-ordered without a change of content still verifies. |
| Independent CLI | `scripts/verify-trail.ts` | Trusts only the anchor file and the public key. `--database` recomputes every chain from `events` (the URL comes from `PIN_VERIFY_DATABASE_URL`, never argv). `--bundle` checks bundle integrity (content digests, event hashes, the canonical manifest digest, reported as `digestScheme`), that the manifest is authenticated by its attestation (`manifestAuthenticated`), and that the anchor is present in the export. A format v1 bundle reports `Manifest not authenticated (format v1)` and exits 1. `--witness-log` adds the witness's head log: its own hash chain is checked, its anchors join the check, and every exported anchor must be in it. Exit status is 0 (valid), 1 (invalid) or 2 (usage). |

When anchoring is not configured, the routes return 409, evidence carries `attestation: null`, and verification reports `anchorCheck.configured: false`. Startup fails on a misconfiguration: an unreachable witness, a key file beside the witness, a local signer without opt-in or in production, an unreadable or non-Ed25519 key, missing `PIN_ANCHOR_DIR`, a TSA without a signer, or a TSA host that is not allowlisted.

### RFC 3161 timestamps (optional)

With the witness, the witness requests the timestamp: set `PIN_WITNESS_TSA_URL` (plain `http://`), `PIN_WITNESS_TSA_ALLOWED_HOSTS` and, for any non-loopback TSA, `PIN_WITNESS_TSA_CA_FILE` (the TSA's trust anchors, PEM). Scheduled and on-demand anchors send a TimeStampReq for SHA-256(statement) with a random nonce; evidence-export anchors make no network call. Redirects are refused and the timeout is 10 s. The witness keeps the token only when the status is granted, the token covers the imprint and nonce and, with a CA file, `pin-chain` verifies it fully (CMS signature, signed attributes, ESS certificate binding, timestamping EKU, certification path valid at `genTime`; not revocation). Otherwise it records `tsa.error`; the anchor itself stays signed. TLS is not used: the verified token signature, not the transport, is what makes a token trustworthy, and it keeps a TLS stack out of the witness. The witness needs egress to that one host (see the runbook).

With the in-process signer (tests and development) the app sends the request as before (`PIN_TSA_URL`, `PIN_TSA_ALLOWED_HOSTS`; https only, except plain http to loopback) and checks only that the token contains the imprint and the nonce.

Offline, `pin-witness verify-log --log heads-<keyId>.jsonl --public-key <pinned.pub> --tsa-ca tsa-chain.pem` verifies every token in the witness log without network access. `openssl ts -verify` remains an independent second check:

```sh
jq -r 'select(.tsa.token) | .tsa.token' anchors.jsonl | head -1 | base64 -d > token.der
openssl ts -verify -token_in -in token.der -digest "$(jq -r 'select(.tsa.token) | .statement' anchors.jsonl | head -1 | tr -d '\n' | openssl dgst -sha256 -r | cut -d' ' -f1)" -CAfile tsa-chain.pem
```

Tests use a local fake TSA (`tests/tsa-fake.ts`). No real TSA is contacted.

## Trust boundary, stated honestly

On the private demo, the app, the witness and the database run on **the same VPS**, in separate containers.

- **Protected:** someone with only database credentials (the `pin` owner, a DBA, a stolen `DATABASE_URL`, or a database-only restore). They can rewrite rows and recompute hashes, but they cannot produce a signature for the new heads. Every earlier anchor contradicts the rewritten chain. They cannot reach the export volume, the witness or the key.
- **Protected since the witness (FR-36):** anyone who controls the app container, including a compromised dependency in the app process. They can no longer read the key, cannot get a rewritten or truncated history signed (the witness refuses forks, replays and stale heads), and cannot alter or truncate the witness's head log, which holds every anchor ever signed.
- **Not protected:** root on the VPS (it can read the witness key and its volume), and anyone who controls the witness container. Only copies that have left the host defend against them: `backup.sh` pulls `anchors.jsonl`, the witness head logs and the public key into `var/backups/`. Pin that public key's fingerprint once, off-host. RFC 3161 tokens from an external TSA (and, later, object-lock storage) bound *when* a head existed, independent of the host.
- **Upgrade path, by strength:** (1) run the witness on a different host (it needs only the app's requests and a volume; `PIN_ANCHOR_WITNESS_URL` points anywhere) or put its key in an HSM; (2) ship the witness log continuously off-host (object lock, see below); (3) also timestamp with an external TSA.

## Anchor witness

Status: v0, 9 November 2026. Requirement FR-36 (high). Code: `crates/pin-chain` (pure verification library), `crates/pin-witness` (daemon), `apps/server/src/anchor-witness.ts` (client). Deployment: the `witness` service in `deploy/compose.yml` and `templates/witness.yaml` in the Helm chart. Operations: [runbook](../development/runbook.md#trail-anchoring).

**Why.** A KMS or HSM would protect the key but would still sign whatever head the app sends. The continuity check (`requireExtends`) ran inside the process it was meant to check. The witness moves both the key and the check into a separate process, so the app proposes and an independent process decides.

**Protocol** (HTTP/1.1, JSON; TCP on an internal network, or a Unix socket):

| Call | Purpose |
|---|---|
| `GET /v1/key` | `{keyId, publicKey, tsaUrl}`; the app reads it at startup and fails if the witness is unreachable |
| `POST /v1/head {workspace}` | The last head the witness signed for that workspace (or null) |
| `POST /v1/anchors {workspace, tenant, trigger, head, segment}` | `segment` is the stored chain after the witness's last head (from genesis on first contact) up to `head`. The witness recomputes every link with `pin-chain`, checks that the segment starts at (or contains) its last signed head and ends at `head`, builds the statement itself (`anchoredAt` from its own clock, its own `keyId`), signs, optionally timestamps, appends to its log with fsync, and only then answers |

Refusals write nothing and are logged by the witness (`fork`, `not-extending` and `tenant-mismatch` at level `alert`): `replay` (the head is already signed), `stale` (a later head is), `fork` (a different hash at, or a gap over, a signed position), `not-extending` (the segment does not start at the signed head), `not-from-genesis`, `head-mismatch`, `corrupt-segment` (a link does not hash or link), `tenant-mismatch`, `malformed`, `too-large` (`PIN_WITNESS_MAX_BODY_BYTES`, default 64 MiB). The app turns a refusal into HTTP 409 and never retries with another history. An evidence export whose checkpoint is already anchored reuses that anchor, because the witness never signs one head twice.

**Head log.** `heads-<keyId>.jsonl` on the witness volume, one line per signed anchor: `{"n", "prev", "statement", "signature", "tsa"}`, where `prev` is the SHA-256 of the previous line (64 zeros for the first). At startup the witness replays it: numbering, `prev` chain, every signature, and per-workspace growth under one tenant. A torn last line or any edit stops the witness. Lines are also valid anchor-export lines, so `verify-trail.ts --anchors` reads the log directly. Each key keeps its own log file. `rotations.jsonl`, written by `pin-witness rotate` and signed by both the old and the new key, carries the last signed head of every workspace to the new key, so the new key's first signature must extend the old key's last head; the witness refuses to start with a new key that has no recorded hand-over while another key's log exists.

**What is verified where.**

| Check | App (TypeScript) | Witness (`pin-chain`) | Offline |
|---|---|---|---|
| Chain links and hashes since the last anchor | `requireExtends` (self-check) | Every request | `verify-trail.ts --database`, `ChainVerifier` in Rust |
| Head extends the last signed head | — | Every request (refuses fork, replay, stale) | `verify-trail.ts --witness-log`, `pin-witness verify-log` |
| Anchor signatures | `openAnchor` | Log replay at startup | Both CLIs, IQ/OQ `--verify` |
| RFC 3161 token | Imprint and nonce present | Full CMS and path verification with `PIN_WITNESS_TSA_CA_FILE` | `pin-witness verify-log --tsa-ca`, `openssl ts -verify` |

**Threat-model delta.**

- *Closed:* reading the anchor key from the app container; signing a rewritten, truncated or replayed history from the app; truncating the only anchor log from the app (the witness log is out of its reach); the app's continuity check being the only check. IQ-WITNESS fails if the app can read the key file or signs in process.
- *Not closed:* a compromised app can still write false *new* events and have them anchored (the witness checks continuity, not content, exactly as before); root on the host or control of the witness container; the window of unanchored events since the last anchor (unchanged, one hour by default); availability: if the witness is down, anchoring and evidence export fail closed (HTTP 409/502) until it is back.
- *New risks and limits (v0):* the witness API has no authentication, so its network must reach the app only (compose `internal` network, Helm NetworkPolicy). First contact sends the whole chain from genesis, bounded by the body limit.
- *Closed 16 November 2026:* the app no longer asks the witness to sign a head inside an open transaction. Before, an IQ/OQ recording signed its own `iq-oq.recorded` head before commit; a rollback after that would have left the witness holding a head that never existed and refusing the real next head as a fork. Every caller now commits first and asks afterwards (see [Attestations](#attestations-evidence-and-iqoq-bundles-format-v2)), and a test checks from a second connection that every head the witness is asked about is committed. There is still no witness reset command; a fork refusal remains an integrity incident.

**Qualification.** Rust challenge tests (tagged `/// @req FR-36`, enforced by the tag check) cover the refusals, restart, log tampering, the TSA path rules and Node/Rust byte agreement; `proptest` properties cover random chains; `cargo-fuzz` targets exist for every parser (`crates/pin-chain/fuzz`). TypeScript tests run the real binary: anchoring, verification through `verify-trail.ts`, a compromised-app simulation, evidence reuse, IQ-WITNESS and the compose/Helm key placement. The cargo-mutants score is recorded in [supply chain](../development/supply-chain.md#rust-boundary-crates-crates).

## Attestations: evidence and IQ/OQ bundles, format v2

Status: 16 November 2026. Before, an evidence bundle's anchor signed only the checkpoint, the head *before* the export. Nothing signed the manifest, so someone who could edit a bundle could change its content and recompute every digest, and the offline check still passed. An IQ/OQ recording signed its own head inside the open transaction (see the threat-model delta above).

**Design.** The witness keeps its "heads only" interface; no new key and no new witness call. The digest to authenticate is put into a Trail event, and the witness signs exactly that event's head after it has committed:

1. In one transaction: write the record or build the manifest, and append the event naming its digest (`evidence.exported` with `manifestDigest`; `iq-oq.recorded` with `reportId`, `resultDigest` and `corroborationDigest`). Commit.
2. Still holding the workspace's anchoring session lock (taken before step 1, so no other anchor can move the witness past the event), send that committed head to the signer (`TrailAnchors.commitAndSign` in `apps/server/src/trail-anchors.ts`, used by `Attestations.commit` in `apps/server/src/attestation.ts`).
3. Return the bundle with `attestation: {event: {seq, prevHash, hash, payload}, anchor: {statement, signature}}` beside the manifest. It cannot sit inside the manifest, because the event names the manifest's digest.

**Offline check** (`authenticateBundle` in `apps/server/src/attestation.ts`, the one rule for both bundle kinds and every format; used by `verify-trail.ts --bundle`, `qualify-installation.ts --verify`, OQ-EVIDENCE and `POST /evidence/verify`): SHA-256(`prevHash` + `"\n"` + `payload`) equals `hash`; the anchor verifies with the pinned public key and names this workspace, `seq` and `hash`; the payload is the expected event type for this run or report and names this bundle's digest. For evidence, the event's `prevHash` must also equal the manifest's `checkpoint.hash` (or genesis), so the checkpoint is covered too. Only the one event's payload is disclosed; it carries metadata the bundle already contains.

**When signing fails after the commit.** The commit stands. Evidence export returns the witness error (409 or 502) and the Trail keeps its `evidence.exported` event; the next export attests afresh. An IQ/OQ report stays recorded, the response carries `attestation: null` and `attestationFailed`, and `POST /api/v1/admin/iq-oq/reports/:id/attest` (quality area, reason, fresh authentication) appends `iq-oq.attested` (report id, result digest, manifest digest) and has that signed. A retry never needs the old head, so it works even after the witness has signed later heads. `GET` of a report joins the earliest signed `iq-oq.recorded` or `iq-oq.attested` event from `trail_anchors`.

**Older bundles.** Format v1 evidence bundles still have their digests and checkpoint anchor checked; offline they are reported as `Manifest not authenticated (format v1)` and never pass. The server's `POST /evidence/verify` still accepts them, because it authenticates the manifest against its own retained `evidence.exported` event and the anchored chain. IQ/OQ reports recorded before this change keep `anchor` in their immutable record and are verified as v1: they pass on their checkpoint anchor, as when they were recorded. An IQ/OQ bundle of any other format is refused (`Unknown IQ/OQ bundle format`). A v1 checkpoint-anchor failure reads `Bundle: Anchor rejected: …` or `Bundle: Anchor does not sign the bundle checkpoint`, on the server and offline alike.

## Why signed anchors and RFC 3161 rather than immudb or Rekor

Checked 4 October 2026.

| Option | Licence and version | Assessment |
|---|---|---|
| Ed25519 signed anchors (built) | Node `crypto`; no new dependency | The verifier needs only a public key and a JSON file, so a customer's QA can run the check without a new service. The authority stays in Pin's own code, as the owner's library guidance asks. |
| RFC 3161 TSA (built, opt-in) | Standard protocol; no dependency | An independent time source. Qualified TSAs (eIDAS) exist. The only data sent outward is a hash. |
| immudb (separate service) | **BSL 1.1** for v1.9DOM.2 and later (no longer Apache-2.0), latest v1.11.2 | It would be a second database for customers to qualify, operate and back up. Its licence restricts hosted competitive offerings. Its tamper evidence still relies on clients keeping a verified state off-host, which is the same discipline as our anchor file. Rejected for the default; the owner's guidance also excludes it. |
| Sigstore Rekor (public transparency log) | Apache-2.0, latest v1.5.4 | Strongest public non-repudiation, but every entry is an **outward publication** (workspace id, sequence and hash, timing metadata). It is not enabled by default. An opt-in could post only `sha256(statement)` with the anchor public key. Deferred: it needs `PIN_REKOR_URL` with an allowlist, and an owner decision. A self-hosted Rekor is another service to qualify. |
| S3 Object Lock | — | Deferred: see below. |

## S3 Object Lock (deferred)

Writing each anchor as an object in a bucket with Object Lock in compliance mode would give off-host, delete-proof retention. This needs AWS SigV4 signing, `Content-MD5` and retention headers. That is about 80 lines without the AWS SDK, but there is no bucket or credentials to test against, and an untested egress path is worse than none. Self-hosted S3 options, checked 4 October 2026:

- **SeaweedFS:** Apache-2.0, latest 4.48. It supports S3 Object Lock and is the preferred self-hosted target.
- **Garage:** AGPL-3.0, latest v2.4.1. It is acceptable only as a separate service, never linked into the core, and its Object Lock support must be verified before relying on it.
- **MinIO:** AGPL-3.0. The GitHub repository is **archived**, and the last community release was RELEASE.2025-10-15. Do not adopt it.

Plan: add an `ObjectLockSink` called from `TrailAnchors.record` after the file append, with `PIN_ANCHOR_S3_URL` and an allowlisted host. Test it against a local SeaweedFS container. Note that a same-host SeaweedFS adds nothing against host root; only an off-host bucket does.

## Per-workspace append lock

`pin_append_event` used to take the global `pg_advisory_xact_lock(710002)`, which serialised every workspace. It now takes `pg_advisory_xact_lock(710002, hashtext(workspace))`. The two-key form is a separate lock space from the retired one-key 710002. A hash collision only makes two workspaces share a lock.

- **Ordering:** within a workspace, the lock is held until commit, so `seq` order equals chain order and commit order. Notifier, webhook and SSE cursors are all per workspace, so interleaving across workspaces cannot make them skip.
- **Readers:** evidence export and webhook creation take the same lock through `Store.lockChain`.
- **Anchoring lock:** every anchoring of a workspace (scheduled, on demand, attestation) holds the session lock `(710008, hashtext(workspace))` on one connection, from before the attested event's commit until the signature is recorded. The key registry is documented next to `Store.exclusive`.
- **Deadlocks:** a transaction appending to two workspaces in opposite orders could deadlock. Today only workspace creation appends to two workspaces, it runs under `store.exclusive`, and one of the two workspaces is new. Postgres detects any deadlock and aborts one transaction.
- **Test:** `tests/trail-anchors.test.ts`. An open append in workspace A does not block workspace B (it would time out under the old lock), but does block a second append to A. After 40 parallel appends across both, each chain verifies.

## pgaudit

`deploy/Dockerfile.db` builds pgaudit 17.1 (PostgreSQL licence, pinned by checksum) into the same `postgres:17.6-alpine` image (pinned by digest). `deploy/compose.yml` always runs that image and preloads it, and `deploy/pgaudit.sql` enables it for the owner role: `ddl, role, write, misc_set`, with `log_statement = all` for that role only. pgaudit does not log `SET pgaudit.log = 'none'`, but core statement logging does. Conversely, pgaudit's `misc_set` logs `SET log_statement`. Whichever an attacker tries first is therefore recorded; this was verified on a disposable container. A superuser with host access can still change the server configuration and restart. The restart shows up in logs only if they have already been shipped off-host. Rollout steps are in [the runbook](../development/runbook.md#audit-logging). Development and test databases run without pgaudit; nothing in the migrations depends on it.

## Row-level security (assessed, deferred)

Postgres RLS on `records`, `events`, `reservations`, `content_keys` and `trail_anchors` would add database-enforced tenant isolation beneath `Store`'s scope checks. It is not trivial here:

- `Store` issues most reads on the pool outside transactions. RLS needs a per-transaction `set_config('pin.workspace', …, true)`, so every query would move into a scoped transaction.
- Background workers (`listAcrossWorkspaces`, notifier, sweeps, anchoring) read across workspaces. They would need a separate `BYPASSRLS` worker role and connection.
- The owner and `SECURITY DEFINER` functions bypass RLS anyway. RLS defends against an application bug, not against the DBA (the threat in this document).

Plan:

1. Add a `Store.scoped(scope, work)` that opens a transaction and sets `pin.workspace` and `pin.tenant`.
2. Route all request-path reads through it.
3. Add `pin_worker` (BYPASSRLS) for workers.
4. Enable `FORCE ROW LEVEL SECURITY` with `USING (workspace = current_setting('pin.workspace'))` policies, table by table, starting with `events`, each in its own migration with cross-workspace denial tests.

## Deferred, with reasons

- **S3 Object Lock:** no bucket to test against (see above).
- **Rekor:** outward publication, which needs an owner decision.
- **TSA CMS validation in the app process:** done by the witness (`pin-chain`) when a CA file is configured; the app itself still checks only imprint and nonce.
- **Witness on a separate host, or its key in an HSM:** the owner's choice of infrastructure; the witness runs anywhere its URL reaches.
- **Witness reset command and app-to-witness authentication:** open items of witness v0 (see [Anchor witness](#anchor-witness)). The known cause of a needed reset, a signature inside a transaction that then rolled back, is removed.
- **Key rotation across verifiers:** `pin-witness rotate` (runbook, "Witness key rotation") hands the heads over to the new key. A new key still gets a new `keyId` and a new witness log. The server verifies only its own key and counts the others as `anchorsUnverifiable`, while the CLI verifies against one public key per run.
- **Anchor checks inside `restore-check.sh`:** these need a tunnel to the restored database. Run the CLI against a restored database by hand instead (see the runbook).
- **Admin UI for anchors:** the API and SDK are in place; no screen yet.

**Deliberate resets.** A demo reset (`scripts/demo/reset.ts`, name-confirmed) creates a new history. It moves the anchors export to `retired/` inside the anchor directory instead of deleting it, so the old chain's signed heads stay available for audit and the new chain verifies against its own anchors. Nothing else retires anchors; a database that silently restarts its chain still fails verification.
