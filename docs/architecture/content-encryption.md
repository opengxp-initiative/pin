# Content encryption and crypto-shredding

Status: built, with KEK rotation and an optional KMS adapter (October 2026). Implements section 4 of `retention-and-privacy.md` ("append-only Trail vs erasure") for ordinary chat.

## Key hierarchy

- **KEK** (key-encryption key): 32 random bytes in the file named by `PIN_CONTENT_KEK_FILE` (raw bytes, or 64 hex characters). The server refuses to start without it. It is never logged, never in the database and never in an image. `scripts/init-demo.mjs` and `deploy/local-dev-db.sh` create it; `deploy/deploy-private.sh` creates it on the VPS when missing and never transfers, overwrites or prints it. Compose mounts it as the secret `content_kek`. Older KEKs, kept only to unwrap keys not yet rotated, are listed in `PIN_CONTENT_KEK_PREVIOUS_FILES` (see "KEK rotation").
- **DEK** (data key): one random AES-256-GCM key per conversation, stored wrapped by the KEK in `content_keys` (migration `0009_content_keys.sql`), keyed by workspace and conversation, with `kek_id` (the id of the KEK that wrapped it) and `destroyed_at`. The runtime role has SELECT, INSERT and UPDATE but no DELETE; a trigger makes a destroyed row immutable and allows a live row to change only by destruction or by a rewrap that changes `kek_id` with it (`0016_kek_rotation.sql`).
- **KeyProvider** (`packages/content-crypto`, entry point `@pin/content-crypto/keys`): one KEK, with `wrap(dek, context)`, `unwrap(wrapped, context)` and a stable, non-secret `id`. `FileKeyProvider` (Node's built-in AES-256-GCM, 12-byte IV, 16-byte tag, `context` as AAD) is the default. `TransitKeyProvider` is the optional customer KMS adapter. **KeyRing** holds one active provider, which wraps every new key, plus unwrap-only previous providers, and picks the provider for each unwrap by the row's `kek_id`.
- The package `packages/content-crypto` holds the cipher, the key ring, the sealing rules (`@pin/content-crypto/sealing`) and rotation (`@pin/content-crypto/rotation`); `packages/content-crypto/tests/golden.test.ts` pins the stored formats with vectors recorded from the shipped code.
- Sealed values are `{ $sealed: 'v1', cid, ct, digest }`: `ct` is base64 of IV, ciphertext and tag, with AAD binding workspace and conversation; `digest` is the SHA-256 of `ct`.
- Unwrapped DEKs live in a memory cache (TTL 60 s, 1024 keys) and are zeroed on eviction. Each operation clears its own copy after use. Cache lifetime starts before the database read. Destruction invalidates pending cache fills and evicts the key again at the end of a caller-owned transaction. Another server instance can hold a destroyed key for up to one TTL.

## What is encrypted, and what is not

Encrypted (ordinary chat only, `profile = 'ordinary'`):

- Run `input`, `output`, `partialOutput`, `modelInput`, `inferenceInput` and Pi `sessionEntries`; conversation titles (including titles derived from the first input); idempotency records that echo an ordinary run.
- Trail payload fields that carry chat text: `run.created.input`, `run.completed.output`, `run.resumed.partialOutput`, `text_delta.delta`, `turn_end.message/toolResults`, `agent_end.messages`, `tool_execution_*` `args/result`.

The Trail event then stores the ciphertext object in `payload_text`. The hash chain covers the stored payload, so the chain verifies after the key is destroyed. Reads decrypt transparently; for a destroyed key a record carries `erased: true` with empty text, an event carries `erased: true` with the sealed fields null, evidence reports `erased`, and the UI shows "Content erased under the retention policy".

**Not encrypted, by design:** controlled records (sources, drafts, proposals, approvals, commands, evidence, controlled runs and their Trail events). They fall under GxP and retention rules and are never crypto-shredded by users; they are protected by access control, database guards and retention instead. A chat conversation that spawned a controlled run can be erased only if it holds no controlled run (the API answers 403); the retention sweep handles that case under its own rules. Trail metadata (types, ids, times, actors, digests, model and routing) is also plaintext.

## Crypto-shred

`ContentCrypto.destroy(scope, conversationId, reason)` (`store.contentKeys.destroy` in the server) overwrites the wrapped DEK with zeros, sets `destroyed_at` and writes the `content.erased` Trail event in one transaction, then drops the key from memory. It returns `{ erased, reason: 'destroyed' | 'already-destroyed' | 'no-key' }`.

- Retention expiry: `RetentionSweep` calls it with reason `retention-expired` and the service actor, inside the sweep transaction. The sweep checks holds and the controlled class before calling; destruction does not.
- Only a reauthenticated owner can use `DELETE /api/v1/conversations/:id/content`. A controlled run gives 403. An active run, pre-encryption content or a hold on the workspace, owner or conversation gives 409. The server uses the retention function `pin_under_legal_hold` and checks eligibility in the erasure transaction while holding the workspace Trail append lock.
- Private chat path: `POST /api/v1/private-chats/:id/end`, sign-out, workspace switch, the policy switch and the idle sweep destroy a private chat's key with a `private-chat-*` reason ([private chat](private-chat.md)).
- A follow-up checks the database after appending `run.created` and before committing. A resume checks under the same Trail lock before requeuing an interrupted run. A destroyed key blocks both transitions (409), including on a replica whose cache still holds the old key. Private runs also recheck the workspace setting and applicable user and workspace holds.

## Limits to state plainly

- Database backups hold the wrapped DEKs. While the KEK that wrapped them is retained, restoring a backup from before the erasure makes that content readable again. Back up the KEK separately, and treat an erasure as final only when older backups have expired or every KEK they reference has been rotated away and destroyed (see "Retirement").
- Postgres MVCC keeps the old row version until vacuum; zeroing is best effort at the storage level.
- Trail events written before this change keep their plaintext (they are append-only). Reset the demo data at a clear epoch boundary (retention concept decision D6); nothing is reset automatically.
- Webhook payloads carry only event type and ids, never content.

## Legacy data

`encryptLegacyContent` (`apps/server/src/content-migration.ts`) seals existing plaintext ordinary-run content in place through the normal `Store.put` path. `deploy/migrate.ts` runs it after the schema and grants, so the migrate container needs the KEK too. It is repeatable. Run it before the new app starts; an old app instance writing plaintext in the meantime must be stopped first (the deploy script replaces the app after migrating).

## KEK rotation

### Keyset format: one file per KEK

The active KEK stays in `PIN_CONTENT_KEK_FILE`; older KEKs are listed, comma-separated, in `PIN_CONTENT_KEK_PREVIOUS_FILES` and only ever unwrap. Each KEK's id is `file:` plus the first 12 hex characters of SHA-256(`"pin-kek-id"` ‖ key): derived from the key, so it cannot drift from it, needs no counter that must itself be stored and agreed on, and reveals nothing usable about the key. `deploy/escrow-kek.sh` computes the same id for the escrow copy.

A single keyset file holding every KEK was the alternative. It was not chosen because each change to it rewrites a secret that holds every live key: a mistake while editing loses the active key, the escrow copy of the whole set changes on every rotation, and a new parser format would need its own validation. One 32-byte file per KEK keeps the existing secret mount, escrow script and Helm Secret unchanged, lets each KEK be escrowed once and destroyed on its own, and makes retirement a matter of removing one path. The ring refuses a KEK configured twice.

### Rotation job

`scripts/rotate-kek.ts` is a maintenance job, not an HTTP route: rotation needs the KEK files, which only the operator's deployment holds, and nothing a web session presents can authorize it. `KekRotation` (`packages/content-crypto (`@pin/content-crypto/rotation`)`) does the work:

- Per workspace, in batches (default 200), each batch one transaction: lock live rows whose `kek_id` is not the active one (`FOR UPDATE`), unwrap each with its recorded KEK, wrap under the active KEK, check that the new wrap opens to the same key, and update `wrapped_dek` and `kek_id` together. The DEK does not change, so sealed content and the Trail chain are untouched, and caches stay valid.
- Resumable and idempotent: a crash loses at most the open batch (rolled back); a rerun selects what is still under an older KEK. A rerun with nothing to do writes nothing.
- Destroyed keys are never selected, and the trigger refuses to change them. They keep the `kek_id` they had and their zeroed bytes.
- A concurrent erasure waits for the batch's row lock and then destroys the rewrapped row; a key destroyed first is no longer selected.
- One rotation at a time (session advisory lock 710020); a second job exits with an error.
- Trail: `content.kek.rotation-started` (rotation id, target KEK id, source KEK ids, pending count) and `content.kek.rotation-finished` (rotation id, target KEK id, rewrapped, remaining) in each workspace it touches, written as the service actor. A started event without a finished one marks an interrupted run. The events carry fingerprints and counts only; tests check that no KEK, DEK or wrapped key appears in them. Admins see them in the Trail view as governance events.
- Exit codes: 0 when no live key is under an older KEK, 2 when some remain, 1 on error.

A KEK the ring does not hold, or a wrong key presented under a held id, fails closed: the batch rolls back and nothing changes. The server's startup check opens one live key per `kek_id` and refuses to start while any live key is wrapped by a KEK it does not hold.

### Retirement

`rotate-kek.ts --verify-retired <kek id>` counts live keys that reference the KEK. With none it records `content.kek.retirement-verified` in each workspace that holds content keys and exits 0; otherwise it exits 2 and the KEK must stay. The active KEK cannot be retired. Destroyed keys never block retirement: they hold no usable material. After the check, the operator removes the KEK file from the deployment, keeps its escrow copy until every backup that references it has aged out, and then destroys that copy. Procedure: runbook, "Content key escrow and rotation".

### Online rotation

The job works while the app runs, provided the app holds both KEKs: the new one as `PIN_CONTENT_KEK_FILE` and the old one in `PIN_CONTENT_KEK_PREVIOUS_FILES`. That needs a second secret mount and two app restarts (add the new KEK, later remove the old one). Once the app holds the new KEK as active, every new key is created under it, so one pass of the job leaves nothing behind; `--verify-retired` confirms it. The private VPS uses the shorter stopped-app procedure in the runbook because its compose file mounts one KEK, and the Helm chart does not yet template `PIN_CONTENT_KEK_PREVIOUS_FILES`.

## Customer KMS adapter

`PIN_CONTENT_KEY_PROVIDER` selects the active KEK: `file` (default) or `transit`.

`transit` uses the HashiCorp Vault / OpenBao Transit API over plain HTTPS with `fetch`, no SDK. Wrap and unwrap are `POST /v1/<mount>/encrypt/<key>` and `decrypt`, with the DEK as base64 plaintext and the key context as `associated_data`, so the Transit key must be an AEAD type (`aes256-gcm96`, the default). The wrapped value stored in `content_keys` is the Transit ciphertext string (`vault:vN:...`). The KEK id is `transit:<mount>/<key>`; it names the key, not the host.

| Variable | Meaning |
|---|---|
| `PIN_CONTENT_KMS_URL` | Base URL, e.g. `https://vault.example.com:8200`. https required; plain http only on loopback. No credentials, query or fragment. |
| `PIN_CONTENT_KMS_ALLOWED_HOSTS` | Invariant 12 allowlist: comma-separated hostnames, exact match. The URL's host must be listed or startup fails. Redirects are refused. |
| `PIN_CONTENT_KMS_MOUNT` | Transit mount path, default `transit`. |
| `PIN_CONTENT_KMS_KEY` | Transit key name. |
| `PIN_CONTENT_KMS_TOKEN_FILE` | File holding a Vault token limited to encrypt and decrypt on that key. Read on every call, so a Vault Agent sink that renews it works without a restart. |

When `transit` is active and `PIN_CONTENT_KEK_FILE` is still set, that file KEK becomes unwrap-only: moving to the KMS is an ordinary rotation away from it, followed by `--verify-retired file:<id>`. Errors never echo the KMS response body; an unreachable KMS, a refused token or a context mismatch fails closed (the content reads as an error, never as plaintext from elsewhere). Calls have a 10-second timeout. Each uncached key costs one KMS call; the 60-second cache bounds the rate.

Scope and limits:

- Tested against a local test double of the Transit encrypt/decrypt subset (`tests/kek-transit.test.ts`), not against a live Vault or OpenBao server. Run the rotation against a staging Vault before relying on it.
- Version rotation inside Vault (`transit/keys/<key>/rotate`) is Vault's own: old ciphertexts keep decrypting while `min_decryption_version` allows. Pin's job rewraps only when the KEK id changes, so to move every wrapped key onto a fresh key, configure a new Transit key name and run the job.
- Vault namespaces (Enterprise `X-Vault-Namespace`), mTLS client certificates and other auth methods than a token file are not implemented.
- AWS KMS, Azure Key Vault and Google Cloud KMS are not implemented. Each needs request signing or an OAuth flow that is more than a small `fetch`; a new `KeyProvider` with the same three members (Encrypt/Decrypt with `context` as the encryption context, a stable id) and its host in the allowlist is the extension point. A PKCS#11 HSM adapter is out of scope: it needs a native module in the server image. Vault Transit can front an HSM where that is required.
- Only one KMS key is held at a time; moving between two Transit keys needs both, which the ring supports but the environment does not yet express.
