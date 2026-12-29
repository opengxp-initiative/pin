# Plan: typed tables for the hot record kinds

Status: plan only. Nothing here is implemented. It starts when the criteria below are met; the data dictionary
(`README.md`, `schemas/`) is its precondition, because a column set is only as stable as the schema behind it.

## Why, and why not yet

The single `records` table (`workspace, id, kind, tenant, data jsonb`) is the right shape for the MVP: one set of
authority checks (`Store` scopes every read and write), one set of protection triggers, one retention and legal-hold
mechanism. Its costs show up on a few kinds:

- `Store.list(kind)` reads every record of a kind in a workspace and filters in JavaScript. Hot callers today:
  `run` (8 call sites), `source` (7), `user` (6), `idp` (5), `proposal` (4).
- Queries on JSON fields have no index: `data->>'conversationId'`, `data->>'profile'`, `data->>'status'`,
  `data->>'actorId'` (retention sweep, delete guard, expiry), `data#>>'{scope,type}'` (legal holds).
- Integrity that the schema describes (not null, foreign keys, enums) is enforced only in application code.
- Credentials and users are looked up by a global unique id through a partial unique index
  (`records_global_identity`), which a typed table would make a plain primary key.

Do not extract before the schema has stabilised: every extracted kind is a second place to change per field. The
dictionary's `--check` and the warn-then-strict validation are what prove stability.

## Candidate kinds, in order

Order is by risk first (smallest authority surface), then by pain.

1. `run` and `conversation`. The largest rows (input, output, session entries), the worst `list` pattern, and the
   queries the retention sweep and delete guard run on `conversationId`, `profile`, `status`, `actorId`.
2. `proposal` and `command`. Approval and execution state; looked up by run, status and actor; reconciliation scans
   `status in ('executing','uncertain')` across workspaces.
3. `source`. Large `text` and `chunks`; listed per run; immutable, so the easiest to dual-write.
4. `user`, `credential`, `delegation`, `device`, `grant`. Authority records. Last, because the authentication path
   must not regress, but the biggest integrity gain (global unique ids, expiry index, revoked flag).
5. `notification`, `email-outbox`, `delivery`. Queue-shaped: they want `(status, next_attempt)` indexes, and the outbox
   and delivery rows are the only kinds already treated as a work queue.

Stay in `records` (low volume, heads and settings, always read by id): `policy`, `*-settings`, `idp`, `workspace`,
`team*`, `legal-hold`, `retention-*`, `privacy-screening`, `budget-*`, the revision and head kinds of Registry, agents,
use cases and schedules. They are small, the revisions are immutable by trigger already, and a typed table buys little.

## Migration approach per kind (expand, dual-write, backfill, switch reads, contract)

Every step is its own release and its own versioned migration in `deploy/migrations`; every step is reversible until
the last one.

1. **Expand.** Add the typed table in a new migration. Columns come from the kind's current JSON Schema: required
   fields become `NOT NULL`, enums become `CHECK` constraints or Postgres enums, the whole document stays in a
   `data jsonb` column during the transition so nothing is lost. Always `workspace`, `tenant`, `id`,
   `schema_version`, and the same `retention_class`, `retain_until` columns where the kind has them. Primary key
   `(workspace, id)`. No application change; the migration test applies it to a copy of the demo database.
2. **Dual-write.** `Store.put` (the only writer, plus the SQL writers named in `README.md`) writes the typed row and
   the `records` row in the same transaction. A kind-specific mapper (`toRow`, `fromRow`) lives next to the schema
   in `packages/core/lib/records`, so the Zod schema, the JSON Schema and the column list come from one definition.
   Reads still use `records`. A shadow-read check compares both on a sample of reads in `warn` mode and logs
   differences (paths only).
3. **Backfill.** A resumable job copies existing rows in batches (`ORDER BY workspace, id`, keyset pagination),
   re-validating each against the schema. Rows that fail validation are listed, not dropped: they are fixed by a
   reviewed correction or kept as JSON-only with a marker until a human decides. The backfill is idempotent
   (`ON CONFLICT DO UPDATE` on identical data) and records its progress as a `data-migration` record, like the scope
   backfill. It never touches the Trail.
4. **Switch reads.** One release reads the typed table (`list` becomes a filtered SQL query with the new indexes,
   so the `Store.list` call sites that filter in JavaScript are rewritten to named finders). Writes stay dual. The
   shadow comparison stays on. A feature flag per kind (`PIN_TYPED_READS=run,proposal`) allows a rollback without
   a deploy.
5. **Contract.** After a full release cycle with zero shadow differences: stop writing the JSON copy, drop the
   `data` column of the typed table or keep it only for kinds with free-form payloads, and delete the kind's rows
   from `records` in a final migration. The protection triggers and delete guard must already be on the typed table
   (below) before this step; the `records` copy is kept until they are verified. `records` rows of the extracted kind
   are never deleted by the runtime role: the final cleanup runs as the migration owner.

Rollback at steps 1 to 4 is a flag flip or ignoring the new table. After step 5 rollback is a restore from backup,
which is why the cycle in step 4 is not optional.

## Indexes

Derived from the actual query patterns, per kind (all prefixed with `workspace`):

| Kind | Indexes |
| --- | --- |
| `run` | `(workspace, conversation_id)`, `(workspace, actor_id, created_at desc)`, `(workspace, status) WHERE status IN ('queued','running')`, `(retention_class, retain_until) WHERE retain_until IS NOT NULL`, `(workspace, usecase_id)`, `(workspace, schedule_id)` |
| `conversation` | `(workspace, actor_id, created_at desc)`, `(retention_class, retain_until) WHERE retain_until IS NOT NULL` |
| `proposal` | `(workspace, run_id)`, `(workspace, status)`, `(workspace, actor_id)`; unique `(workspace, command_id) WHERE command_id IS NOT NULL` |
| `command` | `(workspace, proposal_id)`, `(workspace, status) WHERE status IN ('executing','uncertain')` |
| `source` | `(workspace, run_id)`, `(workspace, digest)` |
| `user` | primary key `id` globally (replaces `records_global_identity`), `(workspace, email)`, GIN on `identities` or a child table `user_identities(issuer, sub)` with a unique key |
| `credential` | primary key `id` (token digest), `(actor_id)`, `(expires_at) WHERE NOT revoked`, `(delegation_id)` |
| `notification` / `email-outbox` / `delivery` | `(workspace, recipient_id, created_at desc)`; `(status, next_attempt) WHERE status IN ('pending','dispatching')` |

Add an index only with the query that needs it, and check it with `EXPLAIN` on a seeded database; the list above is the
starting hypothesis, not a promise.

## Protection triggers and the delete guard carry over

The guarantees are properties of the data, not of the table. Each step must prove they hold on the new table before
reads switch.

- **Immutable fields.** `pin_protect_record` rules for `run` (`configHash`, `actorId`, `mode`) and `proposal`
  (`digest`, `destination`, `sourceDigests`) become `BEFORE UPDATE` triggers on the typed tables comparing the typed
  columns (`NEW.config_hash IS DISTINCT FROM OLD.config_hash`). Immutable kinds that are extracted (`source`) get a
  trigger that rejects any update. Each trigger is a separate function in its own migration, as
  `pin_protect_retention_revision` already is, so a later migration cannot drop it by redefining a shared function.
- **Authority binding.** `workspace` and `tenant` stay immutable (`NEW.workspace IS DISTINCT FROM OLD.workspace`).
  Foreign keys use `(workspace, id)` pairs, so a row can never point into another workspace.
- **Delete guard.** `pin_guard_record_delete` becomes a per-table guard with the same rules: deny by default, expiry of
  ordinary chat only inside `pin_expire_records` (`pin.expiring`), legal holds respected through
  `pin_under_legal_hold`, and `credential` / `idempotency` / `delivery` rows removable by the owner role. The runtime
  role keeps no `DELETE` or `TRUNCATE` grant on any typed table; the migration revokes it explicitly and
  `applyRuntimeGrants` lists the new tables. `pin_expire_records` is rewritten against the typed `run` and
  `conversation` tables and keeps returning only ids and classes for the content-free Trail tombstones.
- **Retention columns.** `retention_class` and `retain_until` move with `run` and `conversation`; the stamping job
  and the `records_retention` partial index follow them.
- **Encryption.** Sealed fields stay sealed: the columns hold `jsonb` or `text` ciphertext (`$sealed: v1`), the typed
  columns exclude them from any index, and the per-conversation key lookup does not change. Controlled rows stay plaintext.
- **Trail.** Nothing about the Trail or `pin_append_event` changes; `events.run_id` may later become a real foreign key.
- **Tests.** The existing denial tests (immutable run configuration, proposal revision, retained records, protected delete,
  legal hold, no truncate) are run against the typed tables before reads switch. A new migration test asserts that the
  runtime role cannot delete from any typed table.

## Criteria to start, per kind

All of these, not any:

1. The kind's schema version has been unchanged for two releases, and production ran `PIN_RECORD_VALIDATION=strict`
   for a release with no `record.invalid` lines.
2. A measured need: a workspace of realistic size (the target pilot) shows the kind's list or filter queries above an
   agreed latency budget, or the retention sweep or reconciliation scan exceeds its time window. Measure with
   `EXPLAIN (ANALYZE)` and `pg_stat_statements` on the seeded database before building anything.
3. The protection and delete-guard tests for the kind exist and pass on `records` (so they can be re-run unchanged).
4. A backup and restore drill has passed in the same release cycle (`deploy/restore-check.sh`).
5. One owner for the kind, one reviewer, and an independent approver for the migration (it changes a controlled store).

## What does not change

- `Store` stays the only data access layer; callers keep passing `Scope`, and the typed finders keep taking a scope.
  Authority is never read from the typed table's own `actor_id` columns.
- The public API and OpenAPI schema do not change; row shape is internal.
- The data dictionary keeps describing the logical record: the JSON Schema of an extracted kind stays published, and
  its README row gains a `storage` column (`records` or `typed table`).
