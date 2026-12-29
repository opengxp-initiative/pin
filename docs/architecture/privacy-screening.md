# Privacy screening (implemented)

Implements the pre-flight step of `retention-and-privacy.md` section 3.5 with pattern and dictionary matching.

**This is risk reduction, not anonymisation.** It finds what a pattern or the workspace glossary describes. It misses
free-text personal data, indirect identifiers and unlisted terms. Optional local GLiNER checks help with
unstructured German and English chat. They do not prove that the output is anonymous.

## Engine (`packages/privacy`)

Pure TypeScript, no network, no dependencies; the web/Mac client and the server run the same code.
`screen(text, rules, context?)` returns `{ findings, decision, masked, placeholders }`. A finding is
`{ kind, start, end, confidence, action, label, category? }`.

Recognizers: email; phone (DE and international, 8-15 digits); IBAN (mod-97); card (Luhn); German tax ID (structure and
ISO 7064 check digit); social security number (shape only, low confidence); date of birth (only after "geb.", "DOB",
"born" and similar); postal address and person names (heuristic, low confidence); subject/patient IDs and batch/lot
numbers (context patterns plus admin regexes); the glossary (token trie, whole words, case, diacritic and ä/ae
insensitive; zero-width and other invisible format characters inside a word are ignored). Look-alike letters from other
alphabets (Cyrillic "а" for Latin "a") are different letters and are not folded: a known limit. Overlaps cover the
union of matched spans and retain the strongest action, then the more specific kind. Masking uses typed placeholders (`[EMAIL_1]`, `[TERM_2]`),
the same value always gets the same placeholder within one text.

Speed: about 0.3 ms median for 4,000 characters with a 300-term glossary (benchmark test fails above 5 ms).

## Policy

Default matrix (per workspace, editable): ordinary profile warns; controlled profile masks on hosted routes; private
routes allow with a warning. Finding action and matrix cell combine as the stronger of the two. Glossary actions on
private routes are capped at warn unless `strictPrivate` is set. A built-in kind can be switched off (`allow`).

## Chat input (FR-38)

1. Chat (including private chat) and Quick Prompt fetch the signed-in workspace's hashed rule bundle. No draft
   goes to a detection service. Missing rules, a failed check or an effective block disable submission.
2. Screen the complete trimmed draft locally. In addition to workspace rules, recognise common English and German
   contact cues and pasted credentials. By default even a warning becomes a local mask. Chat can preview the
   outgoing text or replace selected text with `[REDACTED]`. Turning auto-mask off for one message leaves
   required masks and blocks in effect. Quick Prompt always masks and refuses oversized chat drafts before slicing.
3. Submit only the prepared string. The server independently checks the received text under current policy.
   Direct API clients keep the workspace warning behaviour. Detected chat credentials are always masked
   (`[SECRET]`) or blocked. Server audit counts describe server findings only, never local replacements.
4. No reversal table is stored. Labels are scoped to one message, not identities across a conversation.
   Verify using synthetic prompts, including private chat, opt-out, failed rules and overlapping terms.
   This does not scrub earlier history, attachments, non-chat handoffs, or arbitrary free-form names.

## Workspace-managed chat models (FR-39)

In **Administration → Data & privacy → Privacy screening → Chat protection**, an administrator or privacy
duty holder chooses one mode. Changes require a fresh sign-in proof, reason and current version. The
Trail records the configuration without prompt text or matched values. Existing workspaces start with no
extra model and per-message choice. A legacy glossary update preserves the model policy.

| Extra detection | What happens | When to use it |
|---|---|---|
| Off | No model runs. Automatic masking can be user-controlled, required or off. With both off, mandatory masks, blocks and credential protection still apply. | Default, rollback and rules-only installations |
| On each Mac | A debounced native check runs before submission. No message is sent while waiting. Chat previews the combined result. | Managed Mac-only pilot with the [GLiNER edition](../../apps/desktop/README.md#optional-gliner-edition) |
| Company Pin server | The server applies rules, checks the remaining submitted text in memory and masks again before run creation. The preview shows the local pass only. | Mixed client fleets and independent enforcement, including direct API and gateway traffic |
| Separate company server | Pin masks by rule first, sends the submitted text to the selected private detector, then applies the returned spans. Clients do not contact it directly. | A dedicated company machine serving all clients of one workspace, without a model installed in Pin |

All model modes require automatic masking, including private chat and Quick Prompt. Select people,
organizations, addresses, email and phone individually. The score is a cutoff, not a calibrated probability.
Start at 0.60, add organizations where customer identification matters and keep the glossary for high-priority
terms. A category set to allow in the action table disables both sources. Matches use the same policy
matrix and overlap resolution. The admin sample tester covers rules only.

The clients refresh on focus and every minute. A draft result is tied to the exact trimmed prompt and rule
bundle. The API rejects stale submitted screening versions. Mac mode also rejects missing versions, so
standard builds, browser chat, gateway and other integrations without support cannot send. A version
number cannot prove a client ran inference. Use a server mode for independent enforcement. Residual PII
can reach Pin itself and, if selected, the separate company detector. The client preview only covers
the local pass. No mode retroactively sanitizes history, document uploads or content returned by tools.

### Company provisioning

1. Use a dedicated Pin server build. From the repository root run `npm ci --prefix apps/pii --ignore-scripts`.
   Keep `apps/pii` alongside the server working directory. The standard production image excludes this
   optional dependency. For a container, extend your already built Pin image with
   `docker build -f deploy/Dockerfile.pii --build-arg PIN_BASE=pin:local -t pin:pii .`.
2. Provide the same pinned `tokenizer.json` and `model_q4.onnx` as the Mac build in a read-only directory.
   Set `PIN_PII_GLINER_DIRECTORY` to its absolute path (container default `/models/gliner`) and
   `PIN_PII_GLINER_WORKSPACES` to a comma-separated allowlist of workspace IDs on **every** replica.
   No URLs or executable paths are accepted from the UI. Restart the server. No provider key is needed.
3. Use a synthetic workspace first. Enable company detection and Organizations. Send
   “We met Anna Weber from Contoso GmbH yesterday.” Check the title, stored input, model echo on the test
   route and Trail. Disable the detector and confirm rule-only behavior before wider rollout.
4. Removal: save Off first, then remove the allowlist and restart to free the in-memory model. Withdrawing
   provisioning before changing policy blocks affected chat requests. A missing model, wrong hash, inference
   failure, overlong word or oversized input stops the check. Limit 12,000 UTF-16 units per model pass.
   The server accepts one scan per process at a time (busy returns 503; retry). Its 20-second inference
   budget is checked between windows and after inference, not during cold startup or an in-flight native call.
   Measure concurrency and memory on the target hardware before general rollout.

### Separate company server (FR-40)

This is opt-in. No address is built in. Use an internal machine reachable from the Pin API, not from
every laptop. The detector is inside your data boundary: it processes submitted ordinary chat text,
including private chat, **after** mandatory rule masking. Names and other identifiers may remain.
Disable body logging, tracing, storage and training on the detector. Restrict its firewall to the
Pin server(s) and allow egress from Pin only to the approved service. Do not publish the port.

1. Provision a private IPv4 address (RFC 1918 or exactly 127.0.0.1 for loopback) and mutual TLS.
   The detector's TLS directory contains `server.pem` (chain with the **IP address** as a SAN),
   `server.key` and `client-ca.pem` (dedicated CA for the permitted Pin clients). Pin needs the
   server CA, its own client certificate chain and its own private key as restricted, read-only
   files. Keep signing keys offline. Do not reuse a broad employee or public client CA.
2. For the reference GLiNER CPU service, copy `apps/pii` without node_modules to the private machine
   (e.g. a Spark), install on the target architecture with Node 26 and stage the same two
   [pinned GLiNER files](../../apps/desktop/README.md#optional-gliner-edition) in the model directory.
   From the repository root, substituting your paths and private address:

   ```sh
   npm ci --prefix apps/pii --omit=dev --ignore-scripts
   node apps/pii/serve.mjs /models/gliner /run/secure/pii 10.20.30.40 9443
   ```

   The reference service checks both hashes before listening and accepts one inference at a time.
   It uses ONNX Runtime CPU, not CUDA. For a GPU service implement the contract below. This is
   a span detector, not an OpenAI-compatible chat endpoint.
3. Configure `PIN_PII_SERVICES` on **every Pin API replica** as a JSON array, then restart.
   Example value (replace all IDs, addresses and paths):

   ```json
   [{
     "id": "quality-de-1", "label": "Quality · Germany",
     "tenant": "company", "workspace": "quality",
     "address": "10.20.30.40", "port": 9443,
     "caFile": "/run/secure/pii/server-ca.pem",
     "certFile": "/run/secure/pii/client.pem",
     "keyFile": "/run/secure/pii/client.key"
   }]
   ```

   Use a unique stable ID for each service and scope. Use a new ID when changing the destination
   or model so the administrator explicitly selects the replacement. No local weights or
   `PIN_PII_GLINER_DIRECTORY` are required on the Pin API. The list is provisioning, not a health check.
4. In a synthetic workspace first, a **workspace administrator** selects **Separate company server**
   in Chat protection, chooses the detector by label and ID, checks the categories, reauthenticates
   and saves with a reason. The privacy duty alone cannot change or remove the selected service.
   Upgrade clients before rollout so the disclosure appears. Repeat the synthetic chat check above;
   stop the test detector and confirm the next submission fails with 503 and creates no conversation.
   Select **Off** and save before removing provisioning. Removing provisioning first blocks chat.

**Wire contract.** Mutual TLS, POST `/v1/analyze`, JSON `{"text":"Anna Weber"}` only. No draft,
history, user metadata or Pin token. Respond HTTP 200, `application/json`, e.g.
`{"spans":[{"start":0,"end":10,"kind":"person","score":0.93}]}`. Return all candidates down to
0.10; Pin enforces categories, threshold and actions. Use UTF-16 offsets into the exact input,
end exclusive, no split surrogate pairs. Kinds: person, organization, address, email, phone.
Return `{"spans":[]}` only after a successful check with no findings. No extra fields or text.
Limit: 12,000 UTF-16 units, 10,000 spans, 1 MiB response, 20 seconds. Busy, invalid, timed out,
redirected and unauthenticated checks fail without fallback or retry. Benchmark concurrency before rollout.

### Pilot evidence

The Pin server CPU adapter was tested locally on the 142 fictional messages of LocalLinter's frozen
`holdout-v2.jsonl` (71 DE / 71 EN, 246 details, 24 clean controls). With all five categories at 0.60,
overlaying the model on the same raw text as the rule engine covered 138 details, including 67/70 names
and 30/31 organizations, with 6/24 clean alerts. Without organizations it covered 108, with 4/24 clean
alerts. Pin's rules alone covered 22, with 1/24 clean alerts. Coverage counts the union of masked characters,
not category correctness. This comparison uses the on-device merge order, not the two-pass server path.
It is a synthetic challenge, not a production accuracy estimate. No customer data or weights are checked in.

## Glossary privacy: hashed client bundle

`GET /api/v1/privacy/screening/client-rules` gives members the glossary only as salted SHA-256 (64 bits) hashes of the
normalised token sequence, plus a 32-bit prefilter of the first token. Whole-term matching works on hashes, so no
plaintext term sits in the renderer, cache or device. This is obfuscation against casual reading, not secrecy: someone
with a dictionary can still test guesses. The server screens again with plaintext terms and is the authority.
Custom ID regexes are sent in plaintext.

## Enforcement (server, before any dispatch)

Run creation (also used by the OpenAI-compatible gateway and agent runs) and `/infer` (question plus source excerpts).
Block returns 422 naming only kinds and counts, never the text. Mask stores and dispatches the masked text; the mapping
is discarded and answers are not re-hydrated. Warn proceeds. `privacy.screened` Trail events carry kinds and counts
only. Rules changes (`PUT /privacy/screening`, admin or privacy role, session, reauthentication and reason) record
`privacy.rules-changed` with counts and a digest.

Not covered yet: text the model pulls in through tools (`source_search` results), uploaded files outside `/infer`.
