# Governed agent schedules: design for owner review

Status: built 4 October 2026 (`b01a041`): approval, delegation, worker and UI; tested in `tests/schedules.test.ts` and `tests/schedule-ui.test.ts`. Phase 1 (agent catalog, on-demand runs) came first. This document was the phase 2 design and remains its reference.

Scope: a schedule fires an approved agent on a timetable so that recurring work (a weekly completeness sweep, a daily summary) happens without someone clicking Run. It must not become a way around invariants 1, 4, 9 and 11 of `implementation-plan.md`.

## Principles

1. A scheduled run is an ordinary Pin Run. It uses the same creation path, frozen config, Trail events and budget admission as an on-demand run. The scheduler adds no authority.
2. A schedule is not an actor. It always runs as one named human, its owner.
3. Unattended means read, draft and propose only. Nothing executes without a human Gate.
4. Doubt stops the schedule. Missed, uncertain, revoked or over-budget firings are recorded and skipped, never silently repaired.

## 1. Owner identity and delegation

- Each schedule has an `ownerId` (a workspace member). Creating it needs that member's session plus reauthentication.
- The owner grants a **schedule delegation**: a `delegation` record (existing kind) scoped to `{scheduleId, agentId, runs:write}` only, with `expiresAt` (default 90 days, max 1 year) and `revoked`. It carries no `gates:decide`, `policy:write`, `commands:execute`, `admin:keys` or `devices:pair`, whatever the owner holds.
- At every firing the scheduler builds the actor from the owner's current membership, then intersects scopes with the delegation, as `Auth.authorize` does today for API clients. It re-checks: owner active and in the workspace, delegation not revoked or expired, schedule `status = active`, agent version still approved, model route still approved and in policy, local-only policy still satisfied.
- Conversations and runs belong to the owner (invariant 9). Admins get no transcript access because they hold a schedule.

## 2. Approval of schedules

- Propose then second-person approve, same as agents: mutable head plus immutable `schedule-revision` records (needs a new protection migration).
- Revision content: agent id and **pinned agent version** (or "latest approved", see open question 2), input template, timetable, timezone, catch-up policy, per-schedule budget cap, `maxConsecutiveFailures`, notification targets, conversation memory choice.
- The approver is a different human with `gates:decide` or admin, with reauth, reason and `expectedVersion`. The approver approves the timetable and cost envelope, not the model's future output.
- Any change to those fields is a new revision needing a new approval. Pause, resume and delete by the owner or an admin need no second person (they only reduce activity).
- A schedule can be proposed only against an agent version that is currently approved.

## 3. Timetable and timezone

- Two forms only: `interval` (every N minutes, N >= 15) and `cron` (five fields, no seconds, no `@reboot`). Minimum spacing 15 minutes, enforced when the revision is proposed, and maximum 96 firings a day per schedule.
- Every schedule stores an IANA `timezone`. Cron is evaluated in that zone. Next-fire times are computed in the zone and persisted as UTC.
- DST: a nonexistent local time (spring forward) fires at the next valid instant; an ambiguous time (fall back) fires once, at the first occurrence. Interval schedules ignore the zone.
- Server UTC time is the only clock (invariant 7). Fire times are bucketed to the minute; the `fireKey` is `scheduleId:revision:scheduledForUtc`.

## 4. Missed runs and catch-up

- The scheduler ticks every 30 s and selects active schedules with `nextFireAt <= now`.
- **Default policy: `skip`.** If the service was down or the previous run blocked the slot, the missed slots are recorded as one `schedule.missed` Trail event (count and first/last slot) and the schedule moves to the next future slot. No backfill.
- Optional `catchUp: once`: if at least one slot was missed, fire exactly one run for the latest missed slot, flagged `catchUp: true`, then continue on the normal timetable. There is no `all`. Maximum lateness for any firing is one interval or 6 h, whichever is smaller; older than that is skipped.
- After a restart, an administrator-visible banner lists schedules that skipped slots.

## 5. Single-flight

- At most one run per schedule is `queued` or `running`. If a firing becomes due while one is active, that slot is skipped as `schedule.skipped` (reason: previous run active). It is not queued.
- A run left `interrupted` or `outcome_uncertain` by a restart also blocks the schedule until a human acknowledges it (section 8).
- Across schedules, runs are subject to the existing global rule of one paid request concurrently; a firing that cannot get a reservation is skipped, not delayed.

## 6. Budget admission

Admission happens per firing, before the run is created, in this order. Failing any step records `schedule.skipped` with the reason and creates no run.

1. Per-firing cap: `capUsdPerFiring` from the approved revision (USD 0 to 4.50; 0 means private models only). A hosted firing with no cap is skipped, and so is one whose cap exceeds what the owner's layers and the global ceiling still allow. (Earlier drafts named `capUsdPerDay` and `capUsdPerRun`; neither was built.)
   The cap is also enforced while the run works (since 16 November 2026): the run is created with `schedule.capUsdPerFiring`, and every paid attempt is admitted against a `firing` budget layer whose spend is that run's settled, held and uncertain reservations. An attempt that would pass the cap is refused with HTTP 402, "This scheduled run reached its budget cap per firing.", and the run stops the same way as when any other layer refuses; the refusal and the layer are in its Trail (`budget.reserved` lists the `firing` layer of each admitted attempt). Runs fired before that change carry no cap and are admitted as before.
2. Global ceiling: the existing persisted reservation (USD 4.50 admission ceiling and uncertainty reserve). Scheduled firings get no priority over interactive use; an interactive reservation is never preempted.
3. Free routes (company-private, test) skip step 1's money check but still count firings per day.

The first reservation failure for a hosted route auto-pauses nothing by itself; three consecutive budget skips pause the schedule (section 8).

## 7. Unattended action limits

- Chat agents: allowed (read-only reasoning, no tools).
- Documents agents: `source_search` over retained sources only. A scheduled run may not receive new uploads, so its input is the template plus data already retained; it cannot read local folders (no desktop device is present).
- Output may become a **draft or a proposal** (existing `proposal` records, status `pending`). It lands in the owner's Review queue or the assigned reviewers' queue.
- Never allowed unattended: approving or committing a proposal, `apps.write`, `apps.browser`, file writes, command dispatch, policy or Registry changes. The agent tool allow-list in a schedule revision is validated to contain no side-effecting tool, and the executor rejects any such tool call at dispatch regardless of agent definition. This is invariant 4: a human Gate with fresh reauth sits between any proposal and any effect.
- Controlled use cases: a schedule against a controlled run needs the same use-case binding and eligible reviewer other than the owner, or it is refused at proposal.

## 8. Failure, uncertainty and auto-pause

| Outcome | Behaviour |
|---|---|
| Run `failed` or `cancelled` | counts toward `consecutiveFailures`; next slot fires normally |
| Run `interrupted` (restart) | no automatic re-run; marked `needs-attention`; schedule keeps firing only after the owner acknowledges |
| Cost or model outcome `uncertain` | schedule moves to `paused:uncertain` until an administrator reconciles per the existing budget flow |
| Skips for revocation, budget, policy | recorded; revocation conditions pause immediately (section 10) |
| `consecutiveFailures >= N` (default 3) | status `paused:failures`, notification sent, resume needs the owner |

Success resets the counter. Every state change is a Trail event.

## 9. Trail events and notifications

Trail (same transaction as the state change): `schedule.proposed`, `.revision-proposed`, `.approved`, `.rejected`, `.paused`, `.resumed`, `.delegation-granted`, `.delegation-revoked`, `.fired` (with `fireKey`, run id, config hash), `.skipped` (reason), `.missed`, `.auto-paused`, `.retired`.

Notifications, on `auto-paused`, `needs-attention`, a proposal waiting for review, and first failure after success:
- In-app: an item in the owner's and assigned reviewers' queues.
- Webhook: existing signed webhooks gain `schedule.*` event types. No email in this phase (no new egress; invariant 12).
- Notification content is metadata only (schedule name, state, run link), never model output.

## 10. Revocation semantics

All are checked at firing time and at run dispatch, not only when the change happens.

| Event | Effect |
|---|---|
| Owner deactivated or removed from the workspace | all their schedules `paused:owner-revoked`; no reassignment. An admin may propose a new revision with a new owner, which needs approval and a new delegation from that owner |
| Owner loses `runs:write` or the delegation is revoked or expires | `paused:delegation` |
| Agent retired, or its pinned version superseded | `paused:agent` (pinned) or follows the newly approved version only if "latest approved" was approved (open question 2) |
| Model route revoked or removed from policy | the firing is skipped, then `paused:model`; no fallback model |
| Tool revoked in policy | tool is dropped by the existing intersection; if the agent's required tools vanish the run still fires without them and the output states it, unless the schedule is marked `requireTools` in which case it is skipped |
| Schedule revision rejected or the schedule retired | no further firings; in-flight run finishes unless cancelled by an admin |

## 11. Restart and duplicate prevention

- `nextFireAt` is persisted on the schedule head, not held in memory.
- A firing claims its slot in one transaction: `UPDATE schedule SET nextFireAt = <next>, lastFireKey = <fireKey> WHERE id = $1 AND nextFireAt = <expected>`; zero rows updated means another worker already claimed it. The run is created in the same transaction, and a unique `fireKey` on the run guards a replay.
- Postgres advisory lock `pin-scheduler` per process ensures a single active ticker; a second instance idles. Crash after the claim and before the run starts leaves an `interrupted` run, per the existing recovery rule, not a retry.
- Restart recovery runs the same logic as the 30 s tick; it never replays missed slots (section 4).

## 12. Data model

All stored as `records` JSON, workspace and tenant scoped, like agents.

- `schedule` (mutable head): `id`, `workspace`, `ownerId`, `status` (`proposed|active|paused:<reason>|retired`), `latestVersion`, `approvedVersion`, `versions{}`, `nextFireAt`, `lastFireKey`, `consecutiveFailures`, `delegationId`.
- `schedule-revision` (immutable, protected by trigger): `scheduleId`, `version`, `agentId`, `agentVersion | "latest"`, `input`, `kind` (`interval|cron`), `expression`, `timezone`, `catchUp` (`skip|once`), `capUsdPerFiring`, `maxConsecutiveFailures`, `requireTools`, `notify`, `reason`, `proposedBy`, `createdAt`.
- `schedule-firing` (immutable, protected): `fireKey`, `scheduledFor`, `outcome` (`run|skipped|missed`), `reason`, `runId`. Gives an auditable ledger separate from the Trail.
- Run records gain `schedule: {id, version, fireKey}` and bind it into the config manifest.

## 13. API sketch

| Route | Purpose |
|---|---|
| `GET /api/v1/schedules` | members see their own; admins and reviewers see those pending decision |
| `POST /api/v1/schedules` | propose (owner session + reauth + reason) |
| `POST /api/v1/schedules/:id/revisions` | propose a change |
| `POST /api/v1/schedules/:id/decision` | approve/reject/retire by a different human (reauth, reason, `expectedVersion`) |
| `POST /api/v1/schedules/:id/pause` / `resume` | owner or admin; resume re-checks all conditions |
| `POST /api/v1/schedules/:id/acknowledge` | owner clears `needs-attention` |
| `GET /api/v1/schedules/:id/firings` | the firing ledger |
| `POST /api/v1/schedules/:id/run-now` | on-demand firing with the same admission, flagged manual |

## 14. UI states

Schedules live in the Agents section, per agent. States shown as plain status chips: Proposed, Active (next run time in the owner's zone and UTC), Paused (with reason and a Resume button that explains what is blocking), Needs attention (interrupted or uncertain), Retired. A schedule form shows the cost envelope and "Runs as you; cannot approve or execute anything" in plain text. A firing history lists each slot as ran, skipped (reason) or missed. Admins see an approval queue; the proposer's own schedules show "Waiting for another person".

## 15. Owner decisions (4 October 2026)

These decisions replace the open questions, and they take precedence over earlier sections where they differ.

1. **Delegation lifetime.** An admin sets a workspace maximum (default 90 days, ceiling 365). The owner may choose a shorter lifetime, never a longer one. Renewal requires re-approval.
2. **Agent version.** A schedule is **pinned** to the approved agent version (GxP change control). When a newer version is approved, the schedule shows "Update available"; the owner re-proposes with one action, and a second person approves.
3. **Owner leaves.** The schedule pauses and needs a new owner, who must re-propose for approval. Admins cannot silently reassign.
4. **Missed runs.** Default `skip`: each missed firing records `schedule.missed` in the Trail and notifies the owner. The optional `once` policy runs at most one late firing, and only within a starting deadline of at most min(interval / 2, 1 h). There is never a backfill. Rationale: late unattended runs act on stale context. This matches established scheduler practice (Kubernetes CronJob `startingDeadlineSeconds`) and GxP expectations for controlled, attributable execution.
5. **Minimum interval.** Hourly by default. An admin may lower it per workspace to 15 minutes.
6. **Budgets.** Budget scopes are hierarchical: a workspace cap, team caps and individual caps. A schedule's per-firing reservation draws from its owner's individual budget, and every layer must admit it. Pin's ledger stays the source of truth for admission (reserve, settle, uncertainty, Trail binding), because only Pin knows identities, runs and approvals. A gateway such as LiteLLM can be added later as an outer hard stop per virtual key and as a usage-reconciliation source, not as the policy engine.
7. **Controlled schedules.** Allowed. Scheduled runs may produce drafts and proposals into the reviewer queue. They never execute an action without a human gate.
8. **Notifications.** In-app and signed webhook, plus **email** through an admin-configured provider (SMTP or AWS SES). The destination is allowlisted, credentials live in server secrets, a test send is required before enabling, and users opt in. Emails carry titles and links only, never model output or source content.
9. **Revoked tool.** The schedule **pauses**, with the hint "A tool this agent needs was revoked", and requires the owner to edit (a new version, needing approval).
10. **Second approver.** The schedule approver must differ from the schedule owner (four-eyes). They may be the agent's approver, because the two approvals cover different things (content versus unattended operation). A workspace policy option, "require independent approvers", enforces three distinct people where an organisation wants it.
