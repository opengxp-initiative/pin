# High availability

This page states what Pin can and cannot do with more than one app replica today, what the customer must provide, and the recovery numbers the current backup design supports. It is deliberately conservative: where a property was not built or measured, it says so.

## Summary

- The background workers for email, webhooks, schedules, retention, notifications and command expiry are safe with several replicas (table below).
- Agent runs are safe with several replicas (section "Agent runs across replicas"). A run still executes inside the replica that accepted it, but every replica holds a lease, recovery only touches the work of replicas whose lease ran out, and a cancel on any replica reaches the one executing the run. `replicaCount > 1` is supported with `ReadWriteMany` artifacts; the Helm default stays at one replica.
- Sessions and rate-limit counters live in Postgres, so a second replica does not break login or limits.
- Artifacts are files on a volume. Several replicas need `ReadWriteMany` storage; object storage is not implemented.
- Postgres high availability is the customer's to provide. Pin's own backup is a nightly `pg_dump`.

## Workers with several replicas

All workers poll on a timer inside the app process (decision: [operational logging](../development/operations-logging.md#decision-keep-the-in-process-workers-do-not-adopt-pg-boss-or-graphile-worker-now)). Each claims work inside a Postgres transaction, so replicas coordinate through the database and need no leader.

| Worker | Mechanism | Duplicate or lost work |
| --- | --- | --- |
| Email outbox (`email-outbox.ts`) | Lease claim: one transaction locks the row (`FOR UPDATE SKIP LOCKED`) and stamps `claimedBy` and `leaseUntil` (2 minutes) before the send. Only an expired lease is recovered. | At-most-once after the claim (see below). |
| Webhook delivery (`webhooks.ts`) | Same lease claim (30 seconds). The settle step checks that the replica still owns the claim. | At-least-once; every attempt reuses the delivery's `webhook-id`. |
| Webhook enqueue | Subscription cursor advanced under the store's advisory lock (`710001`), after re-reading the cursor inside the lock. | One delivery per event per subscription. |
| Notifier (`notifier.ts`) | Advisory lock `710005`; notification ids are `n:<seq>:<recipient>:<category>` and an existing one is skipped inside the lock, so a replica working from a stale cursor only repeats no-ops. | No duplicates. The cursor can move back briefly; the next tick re-checks idempotently. |
| Schedule worker (`schedule-worker.ts`) | A slot is claimed under the advisory lock and recorded as a firing with the unique key `scheduleId:fireTime`. | One firing per slot. |
| Retention sweep (`retention-sweep.ts`) | `pg_try_advisory_xact_lock` per workspace; a replica that does not get the lock skips. | One sweep at a time. |
| Command expiry (`command-gate.ts`) | Re-reads the command inside `exclusive()` and changes it only if still `executing` and past its window. | Idempotent. |
| Migrations | Dedicated advisory lock (`710003`); the Helm chart also runs them in a pre-upgrade Job. | One runner. |

### Email: at-most-once after the claim

A send that was claimed and then lost its replica has an unknown outcome: the SMTP server may or may not have accepted it. Pin chooses **at-most-once** for email in that case. When a lease expires the mail becomes `uncertain`, a `email.uncertain` Trail event is written, the administrator sees it in the delivery log (Administration, Uncertain email deliveries; `GET /admin/email/deliveries?status=uncertain`), and it is never resent automatically. An administrator may resend it manually, once (`POST /admin/email/deliveries/{id}/resend`: reason, fresh authentication, Trail event `email.resent`): the resend is a new delivery with its own id, and the uncertain record stays, marked with its replacement. The in-app notice that triggered the mail always exists, so a missed email is visible and recoverable, while a silent repeat is not provable either way (invariant 6). A failed send that returned an error (a known outcome) is retried with backoff, up to five attempts, as before.

### Webhooks: at-least-once

Receivers can deduplicate on `webhook-id`, which does not change across retries, so webhooks use **at-least-once**: an expired lease returns the delivery to `pending` (or `failed` after three attempts) and it is sent again with the same id. See [webhook receivers](../api/README.md).

### Claims and leases

A worker that stalls past its lease and then finishes cannot overwrite a record another replica has recovered: the settle step re-locks the row and checks `claimedBy` and the attempt number. For email, a late success may still settle an `uncertain` record that it owns, because its result is then known. The claim limits are checked by `tests/replica-safety.test.ts`: two workers racing the same pending items deliver each once, a live lease is not stolen, an expired lease is recovered.

Delivery claims scan one `kind` of the `records` table with a filter on JSON fields. That is fine at the demo's volumes; a partial index (or the typed queue tables in [the data dictionary plan](../data-dictionary/typed-tables-plan.md)) is the upgrade when queues grow large.

## Agent runs across replicas

Each app instance (one process; one `createServer()` in tests) registers a row in the `instances` table (migration 0017) with an opaque random id, its host and pid, and `lease_until`. A heartbeat every 2 seconds (`PIN_INSTANCE_TICK_MS`) extends the lease to 30 seconds (`PIN_INSTANCE_LEASE_MS`) ahead. All lease times come from the database clock, so replicas need no clock agreement. Code: `apps/server/src/instance-lease.ts`, `run-lifecycle.ts` (`recover`).

| In-flight work | Holder recorded | Recovered when the holder is gone |
| --- | --- | --- |
| Run (`queued`, `running`) | `heldBy`, stamped when the run is queued (creation, `/infer`, resume) | `interrupted`, `run.interrupted` event, never replayed automatically; the text it showed is kept as `partialOutput` |
| Command (`executing`), fixture or device | `heldBy`, stamped at each attempt's admission | command and proposal `uncertain`, `command.uncertain`, never retried (invariant 6) |
| Budget reservation (`held`) | `held_by` column, set by the single admission point | `uncertain`, `budget.uncertain`; it keeps counting against every layer until an administrator reconciles it (invariant 11) |
| Schedule firing (`claimed`) | `heldBy`, set in the claim transaction | `interrupted` and settled, never re-fired |
| Qualification run (`running`) | `heldBy` | `interrupted`, `qualification.interrupted` |

"Gone" means the holder has no row with `lease_until > now()`: it crashed, was stopped, or stalled past its lease. An expired lease is final. The instance's next renewal fails; it then aborts every run it holds (they end `interrupted`) and continues under a new id. A run's result that arrives after recovery does not revive it: the run keeps `interrupted`. An expired lease always means "the outcome is unknown", never "safe to redo".

- **When recovery runs.** At startup, then every 10 seconds on every replica (the sweep), and on a clean shutdown: SIGTERM aborts the local runs (they record `interrupted`), deletes the instance row and recovers what is left at once. A crashed replica's work is therefore recovered by any surviving or restarted replica within about 40 seconds (lease plus one sweep interval). Recovery re-reads each record under a row lock and skips anything that finished meanwhile. Work without any holder predates migration 0017 and is taken only by startup recovery, never by a sweep.
- **Fencing.** A stalled instance cannot spend after its lease ran out: budget admission checks the holder's lease inside the same locked transaction as the reservation (503 otherwise), and before every model attempt the run executor re-reads the run and requires `running`, held by this instance, and a live lease. Run completion and failure lock the run row and keep a status someone else already set (`cancelled`, `interrupted`).
- **Reconciling a held reservation** is allowed only when its holder is gone, or when it is this instance and the run is not active here. An attempt that is still live on another replica is refused (409). A late settlement never overwrites an administrator's reconciliation; it is recorded beside it as `budget.late-result`.
- **Cancel.** `POST /runs/{id}/cancel` records `cancelled` under a row lock on whichever replica receives it (and aborts at once if the run is local). The executing replica polls on its heartbeat for its own runs that are no longer `queued` or `running` and aborts the engine, so a cancel takes effect within one tick (2 seconds); the pre-attempt check means no new model attempt starts after the cancel committed. Polling was chosen over `LISTEN/NOTIFY`: it needs no dedicated connection outside the pool, survives reconnects and failovers without losing a notification, and costs one indexed query per tick only while the replica holds runs. The UI is unchanged: the response is the cancelled run, as before.

- **Streamed text and unfinished runs.** Streamed text reaches viewers only through the Trail: the executor stores it as one `text_delta` event at most every 100 ms (`run-deltas.ts`) and flushes it before any other event and before the run's terminal record. A run that ends `interrupted`, `failed` or `cancelled` without a complete answer records the text it showed as `partialOutput` (sealed like `output` for chats). Recovery on another replica records it from the Trail.
- **Resume.** The owner may resume an interrupted run on any replica (`POST /runs/{id}/resume`, `run-resume.ts`). It is queued again, held by that replica, from the run's frozen input, configuration and sources, and dispatch re-checks policy, qualification, agent approval and budget. It is allowed only when every tool the run started is classed `safe` in the replay classes Pin froze into the run at creation (`qualification-config.ts`: reads only; a tool missing there, or a run from before replay classes, counts as `unsafe`), no command was dispatched under the run, no later run continued its conversation, and it was resumed fewer than two times. The model call is sent and budgeted again; the interrupted attempt's uncertain reservation keeps counting. The earlier partial text moves into the `run.resumed` event. Replay classes stay outside the configuration hash, so adding them did not change any qualified configuration.

Behaviour change for a single replica: after a crash (not a clean stop) the restarted instance interrupts the previous process's runs once that lease has run out, about 40 seconds later, not at startup. Until then the run shows `running` and can still be cancelled. Device commands are held by the instance that admitted them, as before: if it goes away before the device's receipt, the command becomes `uncertain` and the device reconciles it.

## Session and rate-limit state

- Sessions, API credentials and delegations are records in Postgres, so any replica accepts any session. Sign-out and revocation take effect on all replicas at once.
- Rate-limit counters are in the UNLOGGED table `rate_limits` (migration 0012), and the database clock ends each window, so replicas share counts. A Postgres crash clears the table, which only resets windows.
- Idempotency keys serialise per key with a Postgres advisory lock, across processes.
- Per-process state that stays: the event-stream cap (4 streams per credential) is counted per replica, so the effective cap is four per replica; the unwrapped content-key cache holds a destroyed key for at most its TTL on another replica ([content encryption](content-encryption.md)); the OIDC discovery cache is a read-through.

## Artifact storage

Artifacts (uploaded documents, exports, evidence bundles) are files under `PIN_ARTIFACT_DIR`, and their digests are recorded in Postgres. Every replica must see the same files. That needs `ReadWriteMany` storage (NFS, CephFS, EFS, Azure Files). The Helm chart refuses `replicaCount > 1` on a `ReadWriteOnce` claim. Object storage (S3-compatible) is not implemented and would be a code change behind the artifact store, not a configuration option. Back the volume up on the same schedule as the database; a restore needs both from the same moment, and the restore drill checks artifact digests against the database.

## Postgres high availability (customer-provided)

Pin never deploys or fails over its database. The supported ways to get a highly available Postgres 17:

- **A managed service** (RDS, Cloud SQL, Azure Database, or an in-country equivalent) with a multi-AZ standby and automated point-in-time recovery. The simplest option; the provider owns failover.
- **Patroni** (on VMs or in Kubernetes) with a synchronous replica, `pgBackRest` for backups and a connection endpoint that follows the leader (HAProxy or a virtual IP).
- **CloudNativePG** on Kubernetes: a primary with one or two replicas, automated failover, an `-rw` service for the app, and its built-in backup to object storage with WAL archiving.

Whatever is chosen: TLS in transit; the `pin_app` role distinct from the owner (the chart's migration Job uses the owner); and synchronous replication if the target RPO is zero, because asynchronous replication can lose the last transactions at failover.

Pin's connection pool opens new connections after a failover. In the seconds before the new primary is promoted, requests fail with a server error, worker ticks log `background task failed` and retry on the next tick, and Postgres-backed rate limiting fails open for that request.

## Recovery point and time

| Design | RPO | RTO | Status |
| --- | --- | --- | --- |
| `pg_dump` nightly (02:30 UTC timer) plus artifact tarball and Trail checkpoint, 30-day rolling retention | Up to 24 hours of records and Trail events | Provision a host or database, restore the dump and artifacts, verify against the checkpoint, repoint. Hours; the weekly restore drill proves the procedure on synthetic data but is not a measured RTO for a large database | Built (`deploy/backup.sh`, `deploy/restore-check.sh`, `deploy/install-timers.sh`) |
| Continuous archiving with `pgBackRest` (full plus differential backups plus WAL archive), restore to a point in time | Seconds to minutes (the WAL archive interval, `archive_timeout`) | Minutes to an hour; delta restore is fast on a large database | Documented upgrade path, not built or tested here. Needed when an RPO below 24 hours is required |
| Synchronous HA Postgres (Patroni synchronous mode, CloudNativePG, multi-AZ managed) | Zero for committed transactions | Seconds to a few minutes (promotion) | Customer-provided |

A restore from any backup is also bounded by the escrowed content key, which is deliberately not in any backup ([runbook](../development/runbook.md)). Backups are a recovery tool, not a failover: the Trail checkpoint detects divergence, it does not prevent loss of the last day.

## What fails over and what does not

Fails over without operator action (with the right customer-provided pieces):

- An app replica that crashes or is rescheduled: other replicas keep serving sessions and API calls, workers continue, and its leased email and webhook work is recovered when the lease expires (email as `uncertain`, webhooks as a retry).
- A Postgres primary, if the customer runs an HA setup: the pool reconnects and workers resume.
- The browser fixture pod (stateless).

Does not fail over:

- **A run in flight on a lost replica.** Its model call, tool state and stream are gone. Once that replica's lease has run out (about 40 seconds), any other replica marks it `interrupted` and any command it was executing `uncertain`, with no automatic replay. A held budget reservation becomes `uncertain` and needs administrator reconciliation. An interrupted run is rerun by a person.
- **Clients' open event streams.** They end and the SDK resumes with `after=<seq>`.
- **The artifact volume**, unless the storage itself is replicated.
- **The content KEK.** One secret shared by all replicas; losing it loses encrypted chat content. Escrow it offline.
- **A Postgres without HA.** A single database is the single point of failure for every topology below.

## Remaining limits with several replicas

The two former blockers are fixed: startup recovery is scoped to dead holders, and cancel works across replicas (section "Agent runs across replicas", tests in `tests/run-replicas.test.ts`). What remains:

1. **A run does not move.** It executes on the replica that queued it; losing that replica interrupts the run (no failover of a run in flight). Its owner can resume it on another replica from the frozen input when everything it started is replay-safe (above), but this restarts the run; continuing mid-run would need durable engine state, which Pin does not have.
2. **Artifacts need shared files** (`ReadWriteMany`). Object storage (S3-compatible) is not implemented.
3. **Event-stream cap and key cache** are per replica (above): documented weaker limits, not defects.
4. **Detection takes up to about 40 seconds** (lease plus sweep). A shorter lease detects faster but turns a long database or GC stall into an interruption.

## Recommended topologies

1. **Single host, Docker Compose (demo, pilot).** One app, one Postgres, nightly backup to an off-host target. RPO 24 hours, RTO hours. Honest about being one failure domain.
2. **Kubernetes, one app replica, HA Postgres.** The simplest production shape. The pod is rescheduled in about a minute on node loss; Postgres fails over by CloudNativePG, Patroni or the managed service; artifacts on any storage class (`ReadWriteOnce` is fine); add `pgBackRest` or the provider's PITR when RPO below 24 hours matters. Planned maintenance interrupts only the runs in flight.
3. **Kubernetes, several app replicas.** Supported: `ReadWriteMany` artifacts and `replicaCount: 2` or more. The chart then uses `RollingUpdate` and adds a `PodDisruptionBudget` (one pod down at a time) and preferred anti-affinity across nodes. A node loss interrupts only the runs on that node's replica; sessions, workers and new runs continue on the others. Limits are listed above.
