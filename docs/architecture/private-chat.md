# Private chat

Status: built (October 2026), requirement FR-32. Owner decision: a mode for casual questions whose content the employer
never sees and Pin does not keep. Builds on per-conversation content encryption ([content encryption](content-encryption.md))
and the retention machinery ([retention and privacy](retention-and-privacy.md)).

## Product rules as built

- **Switch.** A "Private" switch beside the Chat heading (web and Mac app, same UI). While it is on, one line under the
  subtitle says: "Private chat: not kept. Erased when you leave it or after one hour. Your organisation sees only that a
  private chat ran, with which model and what it cost." It shows only when `/me.privateChat.enabled` is true and
  `routes` is not empty (`apps/web/src/privateChat.ts`). The quick panel has no private mode (deferred).
- **Capabilities.** Chat mode with the `general` preset only: no documents, apps, tools, agents, schedules, use cases or
  controlled runs. Refused on the server (403), whatever the client sends.
- **Models.** Only approved, policy-listed `company-private` routes, plus the `test` route when the test provider is
  enabled. A hosted route is refused with 403 even when the client names it; without a model the first eligible private
  route serves (`PrivateChats.route`).
- **Screening.** Privacy screening runs before dispatch as for any run (invariant 14); block and warn apply unchanged.
  For a private run the stored outcome keeps the decision but not the kind counts. If an administrator
  enables a [separate company detector](privacy-screening.md#separate-company-server-fr-40), it also
  receives the rule-masked submitted text. Pin cannot enforce erasure on a third-party implementation.
- **Not listed, not searched, not reused.** Private conversations and runs are filtered out of `/conversations`, global
  search, MCP `list_runs`, `read_run` and `source_search`. No other run can join a private conversation (409), so
  agents (and their conversation memory) never see it. Evidence export of a private run is refused (409).
- **Access.** Only the owner opens a private run (the existing `canOpenRun` rule: a role never opens a chat). Admins see
  none of its Trail events in the Trail view (run-bound events are owner-only, invariant 9).

## Ending a private chat

The content is crypto-shredded with the existing `ContentCrypto.destroy`: the wrapped key is overwritten with zeros,
`destroyed_at` is set and `content.erased` is written in one transaction. The Trail still verifies and reads "erased".

| Trigger                                                     | Where                                                         | `content.erased` reason           |
| ----------------------------------------------------------- | ------------------------------------------------------------- | --------------------------------- |
| New chat, another conversation, another section, switch off | Client calls `POST /private-chats/{id}/end`                   | `private-chat-ended`              |
| Window reload or close (web), main window close (Mac)       | Client sends the same call with `keepalive` on `pagehide` or the native `pin://window-closing` event | `private-chat-ended` |
| Sign-out                                                    | Server, in `POST /auth/logout`                                | `private-chat-signed-out`         |
| Workspace switch                                            | Server, after the switch                                      | `private-chat-workspace-switched` |
| Administrator turns private chat off                        | Server, in the same transaction as the policy save            | `private-chat-disabled`           |
| Idle past `maxIdleMinutes` (default 60)                     | `PrivateChatSweep`, at startup and every minute               | `private-chat-idle`               |
| A follow-up turn on an idle chat                            | Run creation erases it and answers 409                        | `private-chat-idle`               |

The explicit end cancels the chat's active runs first and waits up to three seconds for them to record it. A run still
in flight elsewhere fails when it next tries to seal content ("Conversation content has been erased").

The sweep interval is `PIN_PRIVATE_CHAT_SWEEP_MS` (default 60000). It needs no lease: destroying a key is one conditional `UPDATE ... WHERE destroyed_at IS NULL`, so exactly one
instance destroys it and writes the event; another finds it destroyed and writes nothing. Because it also runs on
startup, a server that stopped with private chats open erases them on its first pass, at the latest one idle limit
after their last activity. The retention sweep stamps private conversations and runs to expire four hours after their
last activity (the largest idle limit), so their content-free records are deleted soon after, with the usual
`retention.expired` tombstones; a legal hold suspends that deletion as for any record.

## What is kept and what is not

| Item                               | Kept                                                                                     | Not kept                                         |
| ---------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------ |
| Conversation record                | id, owner, `private: true`, time; title is the constant "Private chat" (sealed)          | any title derived from the content               |
| Run record                         | model, routing, frozen configuration, status, times, screening decision, `private: true` | input, output, session state (sealed, then erased) |
| Trail                              | the events below                                                                         | text, digests of text, titles                    |
| Budget                             | reservation amounts and token usage against the person's own layers                      | anything about the content                       |
| Search index, recents, MCP, agents | nothing                                                                                  |                                                  |
| Audit-trail review                 | two numbers: private runs started and private chats ended                                | who, what, how long                              |

## Trail events of a private run

Every event a chat run writes today, decided one by one:

| Event                                                  | Decision                                                                                                                                           |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run.created`                                          | Stripped to `{ private: true, model, routing, preset, policyVersion }`. No input (an ordinary chat seals it here), no full policy, no agent fields. |
| `privacy.screened` (only on warn, mask or block)       | Kept with decision, masked, rules version, route and location; `counts` emptied.                                                                  |
| `run.started`                                          | Kept (empty).                                                                                                                                      |
| `pi_session` / `runtime_session`                       | Kept: engine session id and whether history was restored.                                                                                         |
| `agent_start`, `turn_start`                            | Kept (type only).                                                                                                                                  |
| `text_delta`, `turn_end`, `agent_end`, `run.completed` | Content fields sealed under the private chat's key, as in every chat: the live stream needs them. Erased with the key; they then read as erased. |
| `tool_execution_*`                                     | Never written: a private run has no tools.                                                                                                         |
| `model.attempt` / `model.settled` (unpriced route)     | Kept: attempt id, route, token bounds, turn, outcome and token usage. This is the run's cost.                                                      |
| `budget.reserved` / `budget.settled` (priced route)    | Kept: amounts, purpose and layer references.                                                                                                       |
| `context.config-changed`                               | Kept: ids and a fixed reason.                                                                                                                      |
| `run.failed`, `run.cancelled`, `run.interrupted`       | Kept: status and error message (errors are refusal texts, not content).                                                                            |
| `content.erased`                                       | Kept: conversation id, reason, KEK id.                                                                                                             |

Notes: a sealed field carries the SHA-256 of its ciphertext (random IV), which reveals nothing about the text and lets
the chain verify after erasure; it is not a digest of the prompt or output. The number of `text_delta` events and the
token bounds of an attempt indicate the length of the exchange; that is what the chain and the cost need.

## Legal hold: refused, not exempted

A private chat is refused while an active legal hold covers the person (scope `user`) or the workspace, with "Private
chat is unavailable while a legal hold applies". The check runs on every turn, so a hold placed during a chat stops
further turns.

Why refusing: a hold must preserve what exists, and private chat promises to keep nothing. Exempting private chats from
holds would let a person under a hold create content that is destroyed by design; silently keeping it under the hold
would break the promise in the notice. Refusing keeps both commitments honest. Content written before the hold was set
is still erased when that chat ends (at most one idle limit later), and the erasure is recorded in the Trail; counsel
should confirm this for their hold procedure. `/me` does not disclose the hold; the person learns of it only by trying.

## Admin control

`policy.privateChat = { enabled, maxIdleMinutes }`: default enabled, 60 minutes, range 5 to 240. It is part of the
workspace policy and changes only through `PUT /policy` (reason and fresh authentication, `policy.updated` in the
Trail). A client that omits the field keeps the stored setting. The Administration console shows it on the Workspace policy page.

## Threat model

| Threat                                                                     | Mitigation                                                                                                                                                                                                 |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An employee uses private chat to exfiltrate confidential data to a model   | Company-private routes only (hosted refused on the server); screening still warns or blocks admin-listed terms and personal data; no tools, documents, apps or agents, so nothing reaches another destination. |
| An employee uses it to hide misconduct from a hold                         | Refused while a hold covers the person or workspace.                                                                                                                                                       |
| An administrator wants to read private chats                               | No route returns them to anyone but the owner; the Trail view hides run events; search, MCP and evidence exclude them; content is erased within the idle limit.                                             |
| A client lies (claims a hosted route is private, skips the end call)       | Route and capability checks are server-side; the idle sweep and sign-out end chats the client did not.                                                                                                     |
| A server crash leaves content readable                                     | The sweep runs at startup; keys of idle chats are destroyed on the first pass.                                                                                                                             |
| A replica still holds the key in memory after erasure                      | The unwrapped-key cache lives 60 s; after that no instance can decrypt. Documented limit.                                                                                                                  |
| Backups                                                                    | A database backup taken during the chat holds the wrapped key; while its KEK is retained, a restore can read it (same limit as all chat erasure, see content encryption).                                  |
| Timing and volume                                                          | The organisation sees that a private chat ran, when, on which model, with what cost and roughly how long. This is stated in the notice.                                                                     |

## Works council and data protection

Private chat implements data minimisation (GDPR Art. 5(1)(c)) and privacy by default (Art. 25) for casual use: the
content is not stored beyond the session, and the metadata is limited to what the budget and the integrity of the Trail
need. Because Pin is technically capable of monitoring behaviour, the feature and its metadata fall under co-determination
(BetrVG § 87(1) no. 6). Suggested works-agreement points: private chat content is never accessible to the employer; the
metadata (time, model, cost, counts) is used only for cost control and the audit-trail review, never for performance or
conduct evaluation; the counts in the audit-trail review are workspace totals; a legal hold disables the feature for the
person concerned and the employee learns of it only by the refusal; the setting and idle limit are part of the agreement.
These are drafts for the customer's DPO and counsel, not legal clearance.

## Deferred

- Quick panel (menu-bar prompt): no private mode yet; it creates ordinary chats.
- Quitting the Mac app, an idle-locked session and a lost network leave the end to the server sweep (at most one idle
  limit); the client call is best effort.
- A dedicated typed table or index for private conversations: the sweep reads `records` per workspace; fine at the
  current scale.
