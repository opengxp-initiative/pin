# Internal security review, October 2026

Status: 4 October 2026, base commit `db12726`, fixes in `3adb2f9` and, for the open items the owner then decided, `0195988`. This was an internal review by the development
team with AI assistance (Claude). It is **not** an independent assessment and does not replace one; the brief for an
independent firm is in [`pentest-scope.md`](pentest-scope.md). We publish it so the independent reviewers can start
from what we already know.

## 1. Method

- **Attacker models:** an unauthenticated outsider; an `employee` with a valid session; an assigned `reviewer`; an
  `admin` of one workspace attacking another workspace or the server's shared secrets; an API key, a delegated API
  credential, a paired Mac device credential and a SCIM token each trying to exceed their scopes; text in documents and
  model output (prompt injection); a compromised web renderer inside the Mac app.
- **Static review** of every route (about 150 in 45 files) against the authority primitives (`auth.ts`,
  `context.ts`, `access.ts`, `duties.ts`, `admin-guard.ts`, `fresh-auth.ts`, `session-*.ts`); every raw SQL statement;
  every `new RegExp` and built-in pattern on untrusted text; every outbound request; every server-rendered HTML
  interpolation and the web Markdown renderer; the content-encryption, KEK-rotation, anchor and webhook-signature code;
  the Tauri commands, capabilities, CSP, deep links and the folder-confinement code (`confine.rs`, `files_*.rs`);
  `deploy/` (Dockerfiles, compose, Helm) and the Pi postinstall patch.
- **Dynamic checks:** each fixed finding has a regression test (`tests/security-review.test.ts`, tests `SR-01` to
  `SR-09`; the follow-ups in `tests/security-followups.test.ts`, `tests/admin-purpose-binding.test.ts`,
  `tests/sr17-user-regex.test.ts` and `tests/sr18-verify-limits.test.ts`, plus Rust tests for SR-25 to SR-27; Rust: `rejects_nonregular_oversized_and_unsupported_documents`); hostile-input timings for every privacy
  recognizer and the pandoc parser were measured with 40 000 to 200 000 character inputs.
- **Tooling:** `npm audit` (0 vulnerabilities in 654 packages); `cargo audit` 0.22.2 against the RustSec database
  (1 290 advisories) on `apps/desktop/src-tauri/Cargo.lock` (521 crates): no vulnerabilities, two warnings (below).
- **Not done:** no penetration test against a running deployment, no fuzzing, no review of third-party code beyond
  how Pin calls it, no review of the owner's VPS or DGX host, no Windows build review beyond reading the code.

Severity is CVSS-like but judged honestly for Pin's deployments: a private, single-organisation installation where
workspace administrators are trusted staff. Where a finding matters more on a shared multi-tenant server, both are
given.

## 2. Findings

| ID | Finding | Severity | Status |
|---|---|---|---|
| SR-01 | Assigned reviewer can author, approve and execute a change on another person's run | High | Fixed |
| SR-02 | Source, command and evidence-verify reads skip the role and non-chat checks | Medium | Fixed |
| SR-03 | Plaintext privacy glossary readable through a delegated or device credential | Low | Fixed |
| SR-04 | Qualification pack and audit-review sign-off use the retired global Trail lock | Low | Fixed |
| SR-05 | An open event stream keeps an idle session alive | Low–Medium | Fixed |
| SR-06 | Idempotency fingerprint in the Trail is an unsalted hash that can include the password | Medium | Fixed (history remains) |
| SR-07 | Idempotency lock pool (4 connections) held for the whole handler | Medium | Fixed |
| SR-08 | Server-wide secret names: a workspace admin can send the DeepSeek key or another secret to a host they control, or bypass the USD 5 admission | High (shared server) / Medium (single organisation) | Partly fixed |
| SR-09 | Sign-in rate limit collapses to one global budget behind the shipped proxy topology; "trust all" proxies let clients forge their address | Medium | Fixed |
| SR-10 | Quadratic regex in the pandoc tracked-change parser | Medium | Fixed |
| SR-11 | Quadratic regexes in the email and address recognizers, run on every prompt | Medium | Fixed |
| SR-12 | Mac: destination snapshot reads any file type in a granted folder | Low | Fixed |
| SR-13 | Mac: renderer-supplied grant id reaches a URL path unvalidated | Low | Fixed |
| SR-14 | No admin revocation of API keys, devices or others' delegations; no user deactivation outside SCIM | Medium | Fixed in `0195988` |
| SR-15 | A SCIM token can adopt administrator accounts and steer how they link at sign-in | Medium | Fixed in `0195988` |
| SR-16 | Synchronous scrypt on the event loop; no throttle on failed password confirmations; N = 2^14 | Medium | Fixed in `0195988` |
| SR-17 | User-defined regexes (privacy patterns, qualification checks) can hang the server | Low–Medium | Fixed in `0195988` |
| SR-18 | Evidence and qualification-pack verify load and decrypt the whole workspace Trail; 15 MB body limit on every route | Low–Medium | Fixed in `0195988` (anchor re-check remains whole-chain) |
| SR-19 | Assigned reviewer can still start inference on, or cancel, another person's run | Low | Fixed in `0195988` |
| SR-20 | Fresh-auth purposes bind the action but not the content for admin changes and most decisions | Low | Partly fixed in `0195988` (admin changes; see details) |
| SR-21 | SSRF surface: admin-set OIDC issuer, `company-private` model endpoints, incomplete hosted blocklist | Low | Open |
| SR-22 | Rate-limit table grows with random bearer values | Low | Open |
| SR-23 | Event-stream cap is per credential and per process, not per user | Low | Open |
| SR-24 | A concurrent read can re-cache a data key for up to 60 s after it is shredded | Low | Open |
| SR-25 | Mac: executor commands are callable from the quick and Settings windows | Low | Fixed in `0195988` (Mac click-through pending) |
| SR-26 | Mac: release CSP allows `connect-src https:` and loopback HTTP | Low | Fixed in `0195988` (Mac click-through pending) |
| SR-27 | Mac: no navigation guard on the webviews | Low | Fixed in `0195988` (Mac click-through pending) |
| SR-28 | A device credential can create new folder grants without limit; the 8 h cap only limits renewal | Low | Fixed in `0195988` (cap; trust assumption documented) |
| SR-29 | Windows: write path is path-based between check and commit (junction race) | Low | Open |
| SR-30 | Information exposure to callers without need (see details) | Info | Open |
| SR-31 | Supply chain and deployment hygiene (see details) | Info | Open |
| SR-32 | Cryptographic design notes (see details) | Info | Accepted, documented |

### Fixed in `3adb2f9`

**SR-01: separation of duties between author and approver (High).** `Context.run` lets an assigned reviewer open a
non-chat run, and the write routes used it: `POST /runs/:id/proposals`, `/sources`, `/analyze` and the fixture
`/apps/lookup` and `/apps/browser`. The approval check compared the decider with the **run** owner, not the draft's
author, and execution did not check who executed. A reviewer listed on a use case could therefore write a fixture
change on an employee's run, approve it with their own password and execute it: one person did all three steps, and
the Trail attributed the run to the employee. Fix: `Context.ownRun` (owner only) on those routes; the decision refuses
the run owner **and** the proposal author; execution is author-only. Tests: SR-01 (two tests).

**SR-02: reads that skipped `canOpenRun` (Medium).** `GET /sources/:id`, `GET /commands/:id` and
`POST /evidence/verify` accepted anyone in `run.reviewers`, without the role check and (for sources and commands)
without the non-chat check. A user demoted from reviewer kept reading those sources; on a controlled run in chat mode a
reviewer could read its sources, against invariant 9. All three now use `canOpenRun`. Test: SR-02.

**SR-03: plaintext glossary (Low).** `GET /privacy/screening` checked only the role, which a delegated API credential
or a paired device inherits from the person. It now also requires a human session, like the write route. Test: SR-03.
The same role-only pattern remains in the agent and schedule list views (`decider()`); see SR-30.

**SR-04: Trail lock (Low, integrity).** Since migration 0014 every append takes the two-key lock
`(710002, hashtext(workspace))`. The qualification pack export and audit-review sign-off still took the one-key
`710002`, a different lock, so their snapshot and checkpoint could disagree with concurrent appends. Both now call
`store.lockChain`. Test: SR-04.

**SR-05: idle lock bypass (Low–Medium).** The stream rechecks authority every 5 s through `auth.actor`, which records
activity unless the request is marked background. A stream opened while the person was active refreshed
`lastActiveAt` every minute for up to 10 minutes, so a 5-minute idle lock never engaged while a run streamed. The
stream now marks its own rechecks as background (opening it still counts). Revocation and the absolute lifetime were
always enforced. Test: SR-05.

**SR-06: password-derived hash in the Trail (Medium).** The idempotency fingerprint was `sha256(JSON(body))` with only
the top-level `password` removed. A `proof: {kind:'password', password}` stayed in, and the fingerprint is written to
the append-only `request.admitted` event. The web client sends `proof` with an Idempotency-Key when freezing a test set,
so anyone who can read the Trail could guess that administrator's password offline at SHA-256 speed (the rest of the
body is in the test-set record). The same unsalted hash also survives crypto-shredding of chat input. The fingerprint
now drops `password` and `proof` and is keyed by the client's random Idempotency-Key, which is stored only inside a
digest. Test: SR-06. **Residual: events written before this fix cannot be changed (append-only).** See owner actions.

**SR-07: idempotency lock pool (Medium, availability).** The advisory lock and one of four pool connections were held
for the whole handler, including document extraction (up to 120 s). Four slow idempotent requests stalled every
idempotent write on the server. The lock now covers only the check and the `pending` admission; a concurrent retry
sees the pending record and gets 409. Covered by the full suite (no behaviour change for sequential retries).

**SR-08: shared secret names (High on a shared server, Medium otherwise). Partly fixed.** `credentialRef` names one
server-wide namespace (`PIN_DEEPSEEK_KEY_FILE`, `PIN_CREDENTIAL_FILE_<NAME>`) that every workspace administrator can
reference. An administrator could register an OIDC provider with an issuer they control and `credentialRef: deepseek`;
discovery then names their token endpoint and Pin posts the DeepSeek key there as the client secret. The same works
with another workspace's OIDC or SMTP secret, and with a model route's endpoint. Separately, a `company-private` or
zero-priced route could carry the DeepSeek key and skip central budget admission. Fixed: `readCredential(ref,
destination)` refuses a destination host outside `PIN_CREDENTIAL_HOSTS_<NAME>`; `deepseek` defaults to
`api.deepseek.com`; a route with `credentialRef: deepseek` must be `hosted` with non-zero prices. Test: SR-07.
**Closed (follow-up `fix/credentials-require-host-binding`):** a name without a host binding is now refused for every destination (`readCredential` 503 naming `PIN_CREDENTIAL_HOSTS_<NAME>`), so a secret is sent only to hosts the operator bound it to. Test: `tests/credential-binding.test.ts`.

**SR-09: proxy trust (Medium).** Neither compose nor Helm set `PIN_TRUST_PROXY`, so every client shared the proxy's
address and the sign-in tier (30 per minute) became one global budget: 30 bad logins a minute locked everyone out.
With it set, Fastify trusted every hop and took the leftmost `X-Forwarded-For`, which the client writes. Now the value
is a hop count or a list of proxy addresses/CIDRs (never "trust all"); compose and Helm set one hop. Test: SR-09.

**SR-10 and SR-11: regex denial of service (Medium).** Measured before the fix: the pandoc tracked-change pattern took
7.8 s on 160 KB of `\[` (a DOCX of brackets compresses to a few KB); the email recognizer's unbounded local part took
1 s on 40 000 letters and grows quadratically, on every prompt and source of every user (run input is capped at
200 000 characters); the address recognizer's unbounded street prefix behaved the same on `A-A-A-…`. Fixed with
bounded or linear patterns (the tracked-change pattern now also handles escaped brackets inside a change, which it
silently missed before). After the fix, 25 hostile shapes of 40 000 characters each screen in under 100 ms. Test:
SR-08.

**SR-12 and SR-13: Mac renderer hardening (Low).** `destination_snapshot` returned the bytes of any file (up to
10 MiB) in a granted folder to the renderer, unlike `read_document`; with a broad grant a typo or a compromised
renderer could read key files into the web layer. It now accepts only `.md` and `.docx`, the formats Pin can write.
Grant ids from the renderer are now validated as opaque identifiers before they are put into a server URL path
(`x/../../../runs/abc` reached another route with the device credential). Rust test updated.

### Follow-up: open items closed in `0195988`

The owner delegated the open design decisions to the coordinator. Each item below has a regression test
(`tests/security-followups.test.ts` unless named).

**SR-19 (fixed).** `POST /runs/:id/infer` and `/cancel` now use `Context.ownRun`: only the run's owner may start
inference on or cancel a run. (Inference already refused a reviewer after `Context.run`, so the review overstated that
half, but the attempt was logged as a `run.inspected` review read; cancellation was open to an assigned reviewer of a
controlled run.) Cancelling is the record change the executing replica observes, so it is not a review decision and a
reviewer has no reason to make it. An administrator can stop any run in the workspace as an emergency stop,
`POST /admin/runs/:id/cancel`, with reason and fresh authentication (`adminWriter`); the response carries only the id and
status, so stopping a chat never opens it (invariant 9), and the `run.cancelled` event records `emergencyStop`, the owner
and the reason.

**SR-14 (fixed).** `GET /admin/access` lists active API keys, paired devices and people's API delegations;
`DELETE /admin/api-keys/:id`, `/admin/devices/:id` and `/admin/delegations/:id` revoke one with reason, fresh
authentication and an `access.revoked` event (privileged change in the audit review, governance in the Trail view).
Revoking a key deactivates its API identity (ending delegations to it too); a device loses its credentials and grants and
is refused by `Context.grant`. People unpair their own devices (`GET`/`DELETE /me/devices`) and revoke their own
delegations (`DELETE /delegations/:id`) with their session. Workspaces without SCIM get
`POST /admin/members/:userId/deactivate` and `/reactivate`, which reuse `revokeUserAccess` and the multi-workspace
suspension and write `user.deactivated`/`user.reactivated` with `userId`, so the audit review dates admin leavers like
SCIM ones. The break-glass administrator, oneself, SCIM-managed accounts, added memberships (use Remove) and the last
administrator are refused. All checks read the database, so revocation is immediate on every replica. The web
Administration page has an Access list with Revoke buttons and Deactivate/Reactivate in Members, all through
`AdminConfirm`. Schedule delegations are revoked by pausing the schedule.

**SR-16 (fixed).** Password hashing is async `crypto.scrypt` (`apps/server/src/passwords.ts`) with N = 2^16, r = 8,
p = 2: OWASP's equivalent of N = 2^17, p = 1 at 64 MiB instead of 128 MiB per hash, and at most two hashes run at once,
so a burst of sign-ins needs 128 MiB of the 1.5 GiB app container and leaves the libuv pool free for I/O (about 180 ms
per hash on an M-series Mac). Hashes are stored as `$scrypt$ln=16,r=8,p=2$salt$hash`; the old N = 2^14 hex hashes are
verified and replaced at the next successful sign-in. An unknown username is hashed against a dummy hash with the
current parameters. Five wrong password confirmations by one person in ten minutes pause confirmation for ten minutes
(429, no hashing while paused, one `auth.failed` with reason `confirmation-locked` and the count). Account creation
(bootstrap, new workspace, test fixtures) still hashes synchronously: it is rare and administrator-only. Residual: until
an account signs in once, its legacy hash answers faster than an unknown username.

**SR-15 (fixed).** SCIM never adopts, changes, links (by `externalId`) or deactivates an account created outside SCIM
that holds the administrator role or a duty role, nor the break-glass account (`409 mutability`); an administrator
manages those in Pin, including the new deactivation route. SCIM-created accounts are marked `scimOrigin: 'created'`
and stay SCIM's leavers even if Pin promotes them. Documented in `docs/architecture/identity-sso.md`. Still open: SCIM
controls the email of the people it created, and SCIM tokens have no expiry.

**SR-17 (fixed).** Privacy patterns and qualification-check regexes run on RE2 through the pure-JS `re2js` 2.8.6
(MIT, no dependencies, last release July 2026; it also runs in the browser, where the web client screens text). The native
`re2` 1.27.0 (BSD-3-Clause, maintained) was rejected because it needs a native build or a downloaded binary, which the
image's `npm ci --ignore-scripts` excludes, and cannot run in the browser. Matching time is linear in the input;
built-in detectors stay on `RegExp` (reviewed code, bounded per SR-10/11). Lookahead, lookbehind and backreferences are
refused at save time with a 400 that names the feature; program size is capped at 200 instructions per pattern and 1000
per privacy rule set (`packages/privacy/src/safe-regex.ts`). A stored pattern RE2 cannot run fails closed: screening
blocks the whole text on hosted routes (warns on private routes unless `strictPrivate`) and names the rule; a
qualification case with such a check fails with an error. `(a|aa)+$` and `\w*\w*\w*\w*!` on 40 000 characters screen in
under 200 ms. Remaining: an adversarial rule set at the size cap costs a few seconds on a maximal prompt (bounded, not
unbounded). Tests: `tests/sr17-user-regex.test.ts`, `packages/privacy/test/safe-regex.test.ts`.

**SR-18 (fixed, one part remains).** Evidence and qualification-pack verification read the trusted checkpoint by `seq`
and the export head with `ORDER BY seq DESC LIMIT 1` (`chainHead`, `chainLinkAt` in `trail-chain.ts`). Evidence
verification reads and decrypts only the run's own events; pack export and verify read only the event types a pack
references (never sealed, so nothing is decrypted). The pack verifier renders HTML and PDF only for a manifest whose
digest matches and is retained in the Trail; any other bundle is rejected without rendering (`pdfChecked: false`).
Request bodies default to 1 MiB (`apps/server/src/body-limits.ts`; the largest structured body, a 200 000-character run
input, is 0.57 MiB in 3-byte UTF-8); document uploads, proposal snapshots, evidence and pack verification, test sets and
privacy lists keep 15 MiB, and larger bodies get 413. Remaining: with anchors configured, evidence verification still
re-checks the whole stored chain against the anchors (no decryption); avoiding that needs a persisted verified prefix.
The review's mention of `QualificationExport` was inaccurate: that dataset export never read the Trail. Test:
`tests/sr18-verify-limits.test.ts`.

**SR-20 (partly fixed).** Every administrator change through `adminWriter` now binds its SSO ticket to
`admin:<METHOD> <path>#<sha256>`, the SHA-256 of the canonical body without `reason`, `password` and `proof`
(`adminBodyDigest` and `canonical` in `packages/core/src/canonical.ts`, used by the server and by
`apps/web/src/adminChange.ts`; the audit review's digest now uses the same `canonical`). That covers the workspace
policy, API keys, members and deactivation, access revocation, emergency stops, budgets, teams, webhooks and the other
`adminWriter` routes. Password confirmation is unchanged. Use-case, model, agent and schedule decisions already bind the
id and the version (`usecaseDecide(id, version)` and so on) and were left as they are, as decided; they still do not
bind approve versus reject. Purposes that bind no content and remain as they were: `retention.policy`,
`identity.settings`, `identity.provider:<id>`, `roles.assign:<user>`, `identity.email:<user>`,
`identity.invite:<user>`, `privacy.screening`, `schedule.settings`, `audit-review.settings`, `legal-hold.set`,
`workspace.create:<id>`, `testset.freeze:<usecase>`, `agent.propose`, `model.propose`, `usecase.propose`,
`schedule.propose` and their `revise` forms. A compromised client could still spend a ticket for one of these on a
different payload for the same action.

**SR-28 (fixed).** A device holds at most 50 active folder grants (`PIN_MAX_GRANTS_PER_DEVICE`); the next one gets 409
with a clear message. The trust assumption stays as written: grant creation and the `native-device-upload` provenance
rest on the paired device being honest; the user's session does not co-sign.

**SR-25 (fixed).** The executor commands that touch folders and drafts (`connect_service`, `read_document`,
`upload_document`, `stage_draft`, `write_reviewed`, `destination_snapshot`, `list_files`, `select_folder`,
`rebind_draft`, `reconcile_command`, `revoke_grant`, `end_session`) refuse any window but `main` (`shell::only`,
`apps/desktop/src-tauri/src/executor_commands.rs`). Settings keeps only `native_status` and `disconnect_service`, which
its Account pane uses; the quick panel reaches none of them. Rust tests cover the label sets.

**SR-26 (fixed).** The static CSP no longer allows `https:` or loopback HTTP: `connect-src` is
`'self' ipc: http://ipc.localhost`. The windows are built in setup (`"create": false` in `tauri.conf.json`), and each
HTML response gets the configured server's origin appended to `connect-src` (`webviews.rs`; `csp.rs` accepts only a bare
`http(s)://host[:port]` origin). A page's CSP is fixed when it loads, so every window reloads after a server change; the
"Now connected" notice is lost on that reload, and the person signs in again as before. Loopback appears only when the
configured server is loopback; the dev server is not under Tauri's CSP. Rust tests cover the rewrite.

**SR-27 (fixed).** Every Pin webview has a navigation guard and a new-window handler (`navigation_guard.rs`). Only the
app origin (`tauri://localhost`, `http(s)://tauri.localhost`, the dev URL in debug builds, app `blob:` and
`about:blank`) loads in a window; other `http(s)` and `mailto:` links open in the system browser; every other scheme is
refused; no second webview is created. Remaining: injected script could still hand a URL to the system browser, which the
person would see. Rust tests cover the decision table.

Mac click-through still to do on a real release build (no GUI automation was possible here):

1. Fresh launch without a server: Connect, enter the server, the window reloads to sign-in; sign in and chats load.
2. Web Inspector, if available: `fetch('https://example.org')` is blocked by the CSP, `fetch('<server>/health')` works.
3. Documents: choose a folder, list files, upload a document to a run.
4. Review a draft and write it to the granted folder; it lands on disk. Recovery/reconcile and revoking the grant work.
5. Quit and relaunch: folders return and sign-in works.
6. Quick panel (Alt+Space): send a prompt, get an answer, hand off to the main window; resize and hide work.
7. Settings: Account shows the device, About works, the menu-bar toggle works, Sign out and Disconnect device work.
8. Settings, Change Server to another valid server (or `http://localhost:3000`): all windows reload, sign-in works;
   switch back.
9. An answer with a Markdown link opens the default browser and Pin stays on Pin; a `mailto:` link opens Mail.
10. SSO sign-in through the system browser and the `pin://` callback; opening a signed record downloads it.
11. `tauri dev`: the app loads from `localhost:5173` and hot reload works.
12. From the quick or Settings window's inspector, `__TAURI_INTERNALS__.invoke('read_document', {grantId: 'x',
    relativePath: 'a.md'})` answers "This window cannot do that".

### Original write-up of the items fixed in the follow-up

Kept as written at review time; the follow-up section above says what changed.

**SR-14: revocation gaps (Medium).** API keys (30 days), paired devices (12 h), other users' delegations and user
accounts cannot be revoked or deactivated by an administrator except through SCIM. A leaked key stays valid until it
expires; in a password-only workspace an administrator cannot offboard someone. Proposal: admin routes (reason, fresh
authentication, Trail) to list and revoke API keys, revoke any delegation, unpair a device and deactivate a user via
the existing `revokeUserAccess`. This is in the identity area another work stream is changing (multi-workspace
membership), so it should land there.

**SR-15: SCIM adoption of administrators (Medium).** `POST /scim/v2/Users` adopts the one unprovisioned account with
the same email, excluding only the break-glass administrator. After adoption the SCIM client controls `externalId` and
`email`, which drive sign-in linking. A leaked SCIM token therefore lets its holder take over any other administrator
through their own IdP subject, or deactivate them. Proposal (owner decision): SCIM never adopts or changes accounts with
`role: admin` or a local password unless an administrator confirms in Pin, and SCIM email changes do not feed
email-based linking for other providers. A SCIM token also has no expiry.

**SR-16: password verification cost (Medium).** `scryptSync` blocks the event loop on every login and password
confirmation; confirmations are in the general API tier (600 per minute per credential) with no failure lockout. A
handful of sessions sending wrong confirmations stall all users, and a stolen session can guess about 600 passwords a
minute. N = 2^14 is below current OWASP guidance (2^17). Proposal: async `crypto.scrypt`, a per-user failure counter
that revokes the session after N failures, a separate rate tier for confirmations, and rehash-on-login with a higher N.
Not patched here because `auth.ts` is being reworked concurrently.

**SR-17: user-defined regexes (Low–Medium, insider).** Privacy patterns (admin or privacy duty) and qualification-check
regexes (admin) run with the native backtracking engine; the nested-quantifier filters miss `(a|aa)+$` and
`\w*\w*\w*\w*!`, which take seconds to hours. A privacy-duty holder could make every later prompt hang the server.
Proposal: RE2 semantics for user patterns (`re2` or `re2-wasm`, licence check needed) or execution in a worker with a
time budget.

**SR-18: whole-Trail work per request (Low–Medium).** `POST /evidence/verify`, `POST /qualification-packs/verify` and
the exports load and decrypt the entire workspace Trail to find one checkpoint; the pack verifier also renders HTML and
PDF from the caller's manifest before rejecting it; evidence export holds the append lock while doing so. Every route
accepts 15 MB bodies although only document routes need it. Proposal: read checkpoints by `seq`, the head with
`ORDER BY seq DESC LIMIT 1`, return early on a digest mismatch, and set per-route body limits.

**SR-19: reviewer actions on runs (Low).** `POST /runs/:id/infer` and `/cancel` still use `Context.run`, so an assigned
reviewer can start inference on (and spend budget for) or cancel another person's run. Left to the run-ownership lease
work that is changing `run-routes.ts`; the fix is to use `Context.ownRun` there too.

**SR-20: purpose binding (Low).** Step-up tickets are single-use, actor-bound and short-lived, and the gate decision
binds the proposal digest. Other purposes bind an id at most: `adminChange(method, path)` does not bind the body, and
`agentDecide`, `scheduleDecide` and `usecaseDecide` do not bind approve versus reject. A compromised client could spend
a ticket on a different payload for the same action. Proposal: include the decision and a payload digest in the
purpose.

**SR-28: device-created grants (Low).** A device credential can create grants without a limit, so the 8-hour cap
applies only to renewals, and the `native-device-upload` provenance rests on the client being honest. Proposal:
document the trust assumption; optionally require the user session to co-sign grant creation.

### Open: smaller items (SR-25 to SR-28 are fixed, see the follow-up section)

- **SR-21 SSRF surface (Low).** A workspace administrator's generic OIDC issuer is fetched without a private-address
  check (blind, GET only). `company-private` model endpoints may be any host; the hosted blocklist misses other 127/8
  addresses, `0.0.0.0`, 100.64/10, IPv6 ULA and link-local, and names that resolve to private addresses; the in-house
  loop echoes 300 bytes of a non-2xx body. Proposal: an operator allowlist of issuer and endpoint hosts, resolve-and-check
  at dispatch.
- **SR-22 (Low).** Each random bearer value creates an `api:cred:` row in `rate_limits` before the per-address ceiling
  applies; pruning runs every 500 hits for windows over an hour old.
- **SR-23 (Low).** At most four streams per credential and process; a user with several sessions multiplies the
  250 ms polling.
- **SR-24 (Low).** In the retention sweep, `forget()` runs before the transaction commits, and a read that began
  before the shred can cache the key again for up to 60 s on the same instance. Proposal: forget after commit and
  re-check `destroyed_at` before caching.
- **SR-25 (Low).** There is no Tauri app ACL manifest, so the executor commands (`read_document`, `upload_document`,
  `write_reviewed`, …) are callable from the quick and Settings windows; they load the same local bundle, so this only
  widens the surface. Proposal: `shell::only(window.label(), &["main"])` per command, verified by a click-through on a
  real Mac (not possible in this review).
- **SR-26 (Low).** The release CSP allows `connect-src https:` and loopback HTTP; an XSS could send data to any HTTPS
  host. Proposal: dev-only loopback, and `connect-src` limited to the configured server.
- **SR-27 (Low).** No `on_navigation` guard; a link could load a remote page inside a Pin window (it gets no IPC,
  verified in Tauri 2.12). Proposal: allow only the app origin and open everything else in the system browser.
- **SR-29 (Low, Windows only).** Between `stays_inside` and `MoveFileExW`/`ReplaceFileW` a local process could swap a
  parent for a junction; the post-check reports the write as uncertain. Proposal: handle-relative rename
  (`FileRenameInfoEx` with `RootDirectory`).
- **SR-30 (Info).** `GET /auth/providers?workspace=` reveals whether a workspace exists and its sign-in options;
  `oidc-flow` records are never pruned; the demo fixture service accepts unauthenticated writes on loopback;
  `GET /models/registry` shows private endpoints (such as the DGX relay URL) to any credential including devices;
  agent and schedule lists show all instructions to an administrator's delegated credential (role-only `decider()`);
  a `pin://auth/callback?error=…` link opened during a pending sign-in shows attacker text as Pin's error.
- **SR-31 (Info).** `postgres:17.6-alpine` (compose) and `node:24-bookworm-slim` (`Dockerfile.browser`) are not
  pinned by digest, Helm images are tags; `DATABASE_URL` and the bootstrap password are environment variables
  (visible in `docker inspect` and the pod spec); Helm `appIngressFrom` defaults to every namespace and the Postgres
  egress CIDR to 10.0.0.0/8; the private compose enables the labelled test provider; Mac builds are ad-hoc signed and
  not notarized. `cargo audit` warnings: `proc-macro-error` 1.0.4 unmaintained (RUSTSEC-2024-0370) and `glib` 0.18.5
  unsound iterator (RUSTSEC-2024-0429), both pulled in by Tauri's Linux GTK stack and not compiled into the Mac build.
- **SR-32 (Info, accepted).** Content AAD binds workspace and conversation, not record id and field, and ownership
  fields are plaintext: someone with database write access but no KEK can move ciphertext between records of one
  conversation or rewrite `actorId` and read through the API. The database is trusted for record content; the Trail is
  protected by its hash chain and anchors. Webhook secrets are stored in plaintext (needed for HMAC signing; stripped
  from lists and the Trail). TSA responses are checked structurally only; full CMS verification is the documented
  offline `openssl ts -verify`. The anchor signing key and database write access sit in the same app container, so
  anchoring protects against a database-only attacker, not a compromised app host.

### Verified and found sound

- Authentication: credentials are 256-bit random values stored as SHA-256 digests and found by digest; workspace and
  tenant come from the workspace record, never the caller; delegated scopes are the intersection of user, client,
  delegation and credential; dispatch re-checks membership, credential, client, delegation and policy.
- No request path reads another workspace's record by a caller-supplied id; `locate` and `listAcrossWorkspaces` are
  used only for bearer-secret lookups and workers.
- API key and delegation creation exclude human-only scopes; device pairing needs a session; `Context.grant` checks
  device, owner, workspace, expiry and revocation; SCIM tokens are per workspace, digest-stored and cannot set roles.
- CSRF: SameSite=Strict, custom header and Origin check on cookie writes; OIDC state, nonce, PKCE (timing-safe),
  single-use codes and tickets; back-channel logout verifies an asymmetric JWS, `aud`, `iat`, `jti` replay and `events`.
- SQL: all statements are parameterised; the few interpolations are constants or validated values; migrations contain
  no dynamic SQL.
- Paths: artifacts are named by SHA-256 and checked on read; proposal destinations refuse absolute paths, `..` and
  empty segments. Mac confinement opens each component relative to a directory descriptor with `O_NOFOLLOW`, refuses
  symlinks, special files and files over 10 MiB, never creates parents, writes new files with `linkat` and overwrites
  with `RENAME_SWAP` bound to the reviewed digest, and re-checks the root's device and inode on every call.
- Output encoding: server-rendered HTML escapes `& < > " '` for every stored, user or model value; the web app has no
  `dangerouslySetInnerHTML`; Markdown renders with `skipHtml`, no images and an http(s)/`pin-source:` URL filter; the
  OIDC popup checks message origin and source.
- Outbound: webhooks go only to the fixed loopback fixture with `redirect: 'error'`; TSA and KMS hosts are on operator
  allowlists; extraction, pandoc and model calls have timeouts; email subjects are fixed titles, addresses are
  validated and nodemailer file/URL access is disabled; SMTP hosts are on an operator allowlist.
- Agent runtime: built-in Pi tools, extensions and ambient discovery are disabled; the only tools are read-only
  (`source_search`, `fixture_lookup`); every write is a proposal behind a human gate; turns and tool calls are capped.
- Crypto: AES-256-GCM with a fresh random 96-bit IV per seal and wrap; KEK rotation verifies before overwrite and
  refuses retirement while references remain; shredding zeroes the wrapped key and records the event in one
  transaction; webhook signatures follow Standard Webhooks with a timing-safe compare; no `Math.random` in security code.
- Logs redact authorization, cookies, bodies, queries and secret-named fields; 500 errors are masked.
- Supply chain: `npm audit` clean; the Pi postinstall patch only swaps the nested `brace-expansion` for the
  lockfile-verified root copy and refuses unknown Pi versions; the app image is digest-pinned, non-root, production
  dependencies only.

## 3. Residual risks

1. **Shared server secrets.** Secrets remain one server-wide namespace, but an unbound secret
   (`PIN_CREDENTIAL_FILE_<NAME>` without `PIN_CREDENTIAL_HOSTS_<NAME>`) is no longer sent anywhere, so a workspace
   administrator can direct a secret only to the hosts the operator bound it to. Per-tenant namespacing remains open;
   until then, the demo VPS should not host workspaces for administrators the owner does not trust.
2. **Insider denial of service** is reduced: user regexes run in linear time (SR-17) and password hashing is async and
   bounded (SR-16); the remaining whole-chain anchor re-check in evidence verification grows with the Trail (SR-18).
3. **Revocation** (SR-14) is now immediate for API keys, devices, delegations and people; a leaked API key lives until an
   administrator revokes it.
4. **IdP-side takeover through SCIM** (SR-15) is closed for administrators and duty holders created outside SCIM;
   SCIM still controls the email of people it created, and a SCIM token still has no expiry.
5. **Trusted database and app host** (SR-32): content encryption protects against a stolen backup without the KEK,
   not against a writer with database access, and anchors do not protect against a compromised app container.
6. **Young code.** Everything here was written between 2 and 4 October 2026 and reviewed by the team that wrote it,
   with AI assistance. The independent review in [`pentest-scope.md`](pentest-scope.md) is the control for that.

## 4. Owner actions

- Rotate the passwords of administrators who froze a test set from the web app (or used an Idempotency-Key with a
  password `proof` through the SDK) before `3adb2f9`: a SHA-256 of a body containing their password is in the Trail
  (SR-06).
- Set `PIN_CREDENTIAL_HOSTS_<NAME>` for every configured secret (OIDC client secrets, SMTP, `PIN_LOCAL_CREDENTIAL_REF`); since the host-binding follow-up a secret without it is refused, so an unbound secret shows up as a 503 at first use.
- Confirm the VPS reverse proxy is a single hop (`PIN_TRUST_PROXY=1` is now set in compose), or set the proxy's address.
- SR-14, SR-15, SR-17 and SR-20 were decided by the coordinator on the owner's behalf and implemented in `0195988`;
  review the choices in the follow-up section, and click through the Mac checks for SR-25 to SR-27 on a real Mac.
- Commission the independent penetration test and code review, and fill the contact in `SECURITY.md`.

## Mac click-through checklist for SR-25 to SR-27

Run once on a release build (`apps/desktop/src-tauri/target/release/bundle/macos/Pin.app`) against a local server. Verified without the GUI on 4 October 2026: the bundle is ad-hoc signed and sandboxed, declares one `pin://` scheme, the static CSP has no wildcard `https:`, and the app reached the configured server under it. Still to do by hand:

1. Fresh launch with no server: connect, the window reloads to sign-in, sign in, chats load.
2. Web Inspector: `fetch('https://example.org')` is blocked; `fetch('<server>/health')` works. Use a debug build of the bundled page (`tauri build --debug --no-bundle`): under `tauri dev` the page comes from Vite and Tauri injects no CSP, so the check proves nothing there.
3. Documents: choose a folder, list files, upload a document to a run.
4. Write a reviewed draft to the granted folder; it lands on disk; reconcile and grant revocation still work.
5. Quit and relaunch: folders come back and sign-in works.
6. Quick panel: send a prompt, hand off to the main window, resize, hide.
7. Settings: Account (device), About, menu-bar toggle, Sign out, Disconnect device.
8. Change Server to another valid server or `http://localhost:3000`: all windows reload and sign-in works; switch back.
9. A Markdown link in an answer opens the default browser and Pin stays on Pin; a `mailto:` link opens Mail.
10. SSO sign-in through the system browser and the `pin://` callback; opening a signed record downloads it.
11. `tauri dev` loads from `localhost:5173` and hot reload works.
12. From the quick or Settings window's inspector, `__TAURI_INTERNALS__.invoke('read_document', {grantId:'x', relativePath:'a.md'})` answers "This window cannot do that".

**Click-through on 4 October 2026 (release build, local server).** Passed: 1 (connect, sign in), 3 (folder grant, sandboxed read retained as a source), 5 (relaunch: sign-in and restored folder), 6 (quick panel prompt, answer and hand-off to the main window), 7 (Settings), 8 (Change Server to another origin: windows reload, sign-in works under the new per-server CSP), 9 (an answer link opens the default browser; Pin's own window stays on Pin). Fixed while testing: the quick panel was unreachable when another app holds ⌥Space and the notch hides the menu-bar item (now Window › Quick Prompt); restored folders were not shown in Documents after a relaunch; links in answers were not styled as links; hosted routes repeated "hosted, paid". Not done: 2 and 12 (need the Web Inspector, which the release build does not expose), 4 (reviewed write needs a second signed-in reviewer; covered by native real-service acceptance), 10 (needs a real identity provider), 11 (dev build).

**Remaining checks on 5 October 2026.** Passed: 4 (release build; the employee prepared a synthetic draft as an exact proposal, the reviewer approved it with password re-authentication and an approval meaning through the API, and the employee's app then showed "Approved — ready to write on this Mac" and wrote it: the file on disk has the approved SHA-256 `ec2cf9fe…123fa`, mode 0600, with the provenance front matter), 2 (debug build serving the bundled page at `tauri://localhost`, server `localhost:3000`: `https://example.org` and `http://127.0.0.1:3000` are refused by `connect-src`, `http://localhost:3000/health` answers 200), 12 (Settings window: `read_document` answers "This window cannot do that"; the ACL also refuses opening devtools from that window), 11 (`tauri dev` loads from `localhost:5173` and the Vite client connects; a hot-reload edit was not exercised). The Mac idle lock also showed "Pin is locked" after the inactivity limit. Found and fixed: the draft placeholder showed a literal `\n\n`. Not run: 4's reconcile and grant revocation (covered by `real_continuity_tests.rs`), 10 (real identity provider, deferred by the owner). The release app tested predates the restored-folder fix, so the folder was chosen again.
