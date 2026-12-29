# Budgets, teams and notifications

Status: implemented (October 2026). Owner decisions: `agent-schedules.md` section 15, decisions 6 and 8.

## 1. Strategy: Pin's ledger decides, a gateway can only add a hard stop

Pin keeps the reservation ledger (`reservations` table) as the **source of truth for admission**, because only Pin knows
identities, runs, approvals and schedules. A paid attempt is reserved before dispatch, settled afterwards, and counted as
uncertain when the outcome is unknown (invariant 11).

An LLM gateway such as LiteLLM may later sit outside Pin as defence in depth and as a usage source for reconciliation. It
is not integrated today and is never the policy engine.

| Pin layer                 | LiteLLM equivalent (later)                               | Role                                                                                |
| ------------------------- | -------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Credential cap (demo key) | Virtual key `max_budget` on the key Pin uses per route   | Outer hard stop even if Pin's ledger is wrong or bypassed                           |
| Workspace cap             | Team budget (one LiteLLM team per workspace)             | Same ceiling enforced at the gateway                                                |
| Team cap                  | Team budget or key `max_budget`                          | Optional; Pin's primary-team rule has no direct gateway equivalent                  |
| Individual cap            | Internal-user budget, with Pin passing the user id       | Optional; gateway sees only the identity Pin forwards                               |
| Reconciliation            | Spend logs for the virtual key                           | Source for the administrator's "actual cost" figure on uncertain reservations       |

Rule: the gateway caps are set at or above Pin's caps, so Pin refuses first with a precise message and the gateway only
trips on a Pin defect. A gateway refusal is recorded as an uncertain/failed attempt, never retried automatically.

## 2. Layers

Every paid attempt must be admitted by **every applicable layer**, most specific first:

1. **Individual** cap of the person who owns the run (for a schedule: the schedule's owner).
2. **Team** cap of the person's **primary team**. A person may belong to several teams (assigned by administrators);
   exactly one applies to them: the primary team, else their first team.
3. **Workspace** cap.
4. **Credential** cap: the shared demo DeepSeek key keeps its non-removable USD 4.50 admission ceiling (USD 5 total),
   lifetime and global across workspaces. It applies whenever the route's credential is the demo key (`credentialRef`
   absent or `deepseek`). Company routes (other credentials) are not touched by it.

A layer without a configured cap does not restrict. Caps are USD per period (credential: lifetime).

Which attempts are paid: every hosted route, and any company-private or test route an operator gave a non-zero price
(`chargesBudget` in `registry-model.ts`, used by runs, private chats and qualification runs). A priced non-hosted route
without its own credential is admitted under `route:<route>`, never against the demo key. Unpriced routes record their
token usage in `model.settled` instead of a reservation.

## 3. Atomic admission

`Budget.admit` takes the global advisory lock (`pg_advisory_xact_lock(710001)`, the same lock all Pin ledger writes use),
resolves the layers, sums each layer's spend, and inserts one reservation row that carries every scope id
(`actor_id`, `team_id`, `credential`, `layers` JSON, `purpose`, `schedule_id`, `created_at`). Check and hold happen in one
transaction, so two parallel attempts cannot both pass a nearly-full layer.

Spend counted against a layer: `actual` for settled and reconciled rows, the reserved `amount` for held and **uncertain**
rows. Uncertain amounts therefore count against **every** layer until an administrator reconciles them with a recorded
actual cost, basis and reason (existing flow). Because the lock is global, admission is serialised across workspaces;
this is acceptable at the current scale and trivially replaced by per-workspace locks later.

Invariant 11 is kept where it protects money: one paid request at a time for the **demo key** and one per run. Different
people's runs on company routes may be in flight concurrently, each reserved separately.

### Admission API (for schedules and any caller)

```ts
budget.admit({
  actor,                 // { id, workspace, tenant }: the person whose budget pays (schedule: its owner)
  runId, attemptId,      // attemptId becomes the reservation id used by settle/reconcile
  estimateUsd,           // worst case; > 0
  purpose?: 'interactive' | 'schedule',
  scheduleId?,
  firingCapUsd?,         // scheduled run: its cap per firing, admitted as a `firing` layer over the run's reservations
  credentialRef?,        // route credential; absent or 'deepseek' = shared demo key
  now?                   // via budget.now clock (tests)
}) -> { reservationId, reservedUsd, layers: [{ scope, subjectId, capUsd, remainingUsd }] }
```

It throws HTTP 402 with a message that names the layer ("Your monthly AI budget is used up. Ask your administrator.").
`reserve(attempt, actor, route)` and `settle(result, actor, route)` are unchanged for the run engine; `reserve` prices the
attempt at twice its token bounds and calls `admit`, taking `purpose: 'schedule'`, `scheduleId` and the cap per firing (`schedule.capUsdPerFiring`) from the run record
when it carries a `scheduleId`. A schedule firing therefore needs no special call: create the run as the owner with
`scheduleId` set and the engine admits it against the owner's layers. `budget.precheck(actor, credentialRef)` is a
non-binding early refusal used when a run is created, so the person sees the message where they send.

## 4. Periods

Per-workspace setting `budget-settings`: `resetDay` (1 to 28, default 1) and `utcOffsetMinutes` (default 0, so months
reset at 00:00 UTC on day 1). A reservation belongs to the period containing its `created_at`; a new period starts at
zero without any job. The offset is fixed (no daylight-saving handling). The clock is injectable (`budget.now`).

## 5. Thresholds

On admission and settlement Pin records one `budget.threshold` Trail event the first time a layer's period spend reaches
80% and again at 100% (deduplicated by a `budget-alert` record per layer, period and threshold). The notifier turns these
into notifications: the person for an individual cap, administrators for team and workspace caps.

## 6. Administration and records

- Records (all workspace-scoped): `team`, `team-membership` (id `membership:<user>`), `budget-policy` (`budget:workspace`,
  `team:<id>`, `user:<id>`), `budget-settings`, `budget-alert`. Record ids are unique per workspace across kinds, so ids
  of new kinds must not collide with usernames (hence the prefixes). Nothing is deleted: a cap is removed by setting it
  to null; teams cannot be deleted in this release (empty them and clear the cap).
- API: `GET /api/v1/admin/budgets`, `PUT /api/v1/admin/budgets/{scope}/{subjectId}`, `PUT /api/v1/admin/budget-settings`,
  `GET/POST /api/v1/admin/teams`, `PUT /api/v1/admin/teams/{id}`, `PUT /api/v1/admin/members/{userId}/teams`. Every write
  needs an administrator session, a reason and the administrator's password again, and writes a Trail event
  (`budget.policy-set`, `budget.settings-updated`, `team.created`, `team.renamed`, `team.membership-set`).
- `GET /api/v1/me/budget`: the caller's own layers. A personal cap shows cap and used; team and workspace layers show
  only what is left, never anyone's spend. Employees see nothing in the UI unless a limit stops them.

## 7. Notifications

Categories (users opt in per category; in-app default on, email default off): approvals waiting for you; decisions on your
drafts; a write whose outcome is uncertain; schedules paused, missed or out of date (`schedule.paused`, `schedule.missed`,
`schedule.update-available`, and `schedule.fired` only when its outcome is failed or uncertain); budget at 80% and 100%.

The notifier is a worker like the webhook worker: one persistent cursor per workspace over the Trail, deterministic
notification ids (a replay cannot duplicate), and on first start only the last day of events. Channels: in-app (bell in the
sidebar footer, unread count), the existing signed webhooks, and email.

### Email

- Provider settings in Administration: SMTP (host, port, STARTTLS/TLS, username) or **Amazon SES through its SMTP
  interface** (region only; no AWS SDK dependency). The SES API can be added later behind the same `sendMail` function.
- The password is **a server secret**, referenced by name (`PIN_CREDENTIAL_FILE_<NAME>`, bound to the SMTP host with
  `PIN_CREDENTIAL_HOSTS_<NAME>`; an unbound secret is never sent), like model credentials. It is not stored in the
  database, the Trail, logs, API responses or the UI.
- Egress (invariant 12): an SMTP host must be listed in the server's `PIN_SMTP_ALLOWED_HOSTS`; SES hosts derive from a
  validated region. Unencrypted SMTP is accepted only to a loopback relay. Anything else is refused at save and at send.
- A test message must succeed with the current settings before email can be enabled; changing the host, port, security,
  username, secret name or sender switches email off again.
- Delivery uses an outbox with bounded retries and exponential backoff and a delivery log (status, attempts, short error),
  the same pattern as webhooks. Restart recovery retries an in-flight attempt, which can at worst repeat a notification.
- Privacy: an email has a fixed title and one deep link (`<publicUrl>/#<section>`). There is no parameter through which
  model output, source text, file names or user-authored text can reach it; titles come from a fixed list.

Personal data held: users' email addresses (notification preferences) and the `to` address on outbox records. Retention
class for the retention work: telemetry-class delivery log, 30 days default and at most 90; preferences live as long as the
account.
