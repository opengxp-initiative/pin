import { Context } from './context.ts';
import type pg from 'pg';
import { effectiveChatDays, readRetentionPolicy, type RetentionPolicy } from './retention-policy.ts';
import type { Db, RecordData, Scope } from './store.ts';

const LOCK_KEY = 710004;
const DAY = 86400000;
// A private chat's content is erased within its idle limit (at most four hours); its content-free records follow.
const PRIVATE_RECORD_MS = 4 * 3600000;

/**
 * What happens to an expired conversation's content, called once per conversation inside the sweep's transaction,
 * after its records were deleted and before the tombstone commits. It may run again for the same id (a rolled-back
 * sweep is retried), so it must be idempotent; if it throws, the whole sweep for that workspace rolls back and nothing
 * is deleted. It must never report destruction it did not perform. The server's handler destroys the data key.
 */
export type ConversationExpired = (scope: Scope, conversationId: string, tx: pg.PoolClient) => Promise<unknown>;

type Expired = { rec_kind: string; rec_id: string; rec_class: string; rec_conversation: string | null };
type Stamp = { id: string; retentionClass: string; retainUntil: Date };

/**
 * Hourly-class background job: computes `retainUntil` for ordinary conversations and runs, then deletes what has
 * expired through pin_expire_records and writes one content-free `retention.expired` tombstone per record.
 * Only ordinary content is touched: controlled runs, proposals, evidence and the Trail never expire here.
 */
export class RetentionSweep {
  constructor(
    private c: Context,
    private onConversationExpired: ConversationExpired = (scope, conversationId, tx) =>
      c.store.contentKeys.destroy(scope, conversationId, 'retention-expired', { client: tx }),
  ) {}

  start() {
    this.c.workers.every('retention-sweep', this.c.config.workers.retentionIntervalMs, () => this.sweepOnce());
  }

  /** One pass over every workspace. `now` is injectable for tests. Returns the number of records expired. */
  async sweepOnce(now = new Date()): Promise<number> {
    let removed = 0;
    for (const workspace of await this.c.store.listAcrossWorkspaces('workspace')) {
      const scope = await this.c.store.scopeFor(workspace.id);
      if (scope) {
        removed += await this.sweepWorkspace(scope, now);
        // Keep ephemeral bearer cleanup out of the conversation expiry transaction and its Trail lock.
        await this.c.store.pool.query('SELECT pin_expire_app_tokens($1,$2)', [scope.workspace, scope.tenant]);
      }
    }
    return removed;
  }

  private async sweepWorkspace(scope: Scope, now: Date) {
    return this.c.store.transaction(async tx => {
      // A second instance (or an overlapping tick) skips: the lock is released with the transaction.
      const lock = await tx.query('SELECT pg_try_advisory_xact_lock($1) AS locked', [LOCK_KEY]);
      if (!lock.rows[0].locked) return 0;
      // The Trail serializes policy and preference commits as well as expiry. Read the watermark first.
      const {
        rows: [{ head }],
      } = await tx.query('SELECT COALESCE(max(seq),0) AS head FROM events WHERE workspace=$1', [scope.workspace]);
      const policy = await readRetentionPolicy(this.c.store, scope, tx);
      await this.stamp(scope, policy, tx);
      // Observe all holds and runs that precede the expiry tombstones in this workspace's Trail.
      await this.c.store.lockChain(scope.workspace, tx);
      const changed = await tx.query(
        `SELECT 1 FROM events WHERE workspace=$1 AND seq>$2
          AND type IN ('retention.policy-updated','retention.preference-changed') LIMIT 1`,
        [scope.workspace, head],
      );
      if (changed.rowCount) return 0;
      // Controlled turns invalidate old deadlines. An unstamped ordinary turn committed after our
      // snapshot also changes the chat's last activity. Defer that chat until the next calculation.
      await tx.query(
        `UPDATE records r SET retention_class=NULL, retain_until=NULL
         WHERE r.workspace=$1 AND r.tenant=$2 AND r.kind IN ('conversation','run')
           AND r.retention_class IN ('chat','agent-run') AND r.retain_until <= $3
           AND EXISTS (SELECT 1 FROM records x WHERE x.workspace=$1 AND x.tenant=$2 AND x.kind='run'
             AND x.data->>'conversationId'=CASE r.kind WHEN 'conversation' THEN r.id ELSE r.data->>'conversationId' END
             AND (x.data->>'profile' IS DISTINCT FROM 'ordinary' OR x.retain_until IS NULL))`,
        [scope.workspace, scope.tenant, now.toISOString()],
      );
      const expired = (
        await tx.query<Expired>('SELECT * FROM pin_expire_records($1,$2)', [scope.workspace, now.toISOString()])
      ).rows;
      const sweeper = { id: 'retention-sweep', workspace: scope.workspace };
      for (const item of expired) {
        // Content-free by design: kind, id, class and the policy revision only.
        await this.c.store.event(
          sweeper,
          'retention.expired',
          { kind: item.rec_kind, id: item.rec_id, class: item.rec_class, policyVersion: policy.version },
          undefined,
          tx,
        );
        if (item.rec_kind === 'conversation') await this.onConversationExpired(scope, item.rec_id, tx);
      }
      return expired.length;
    });
  }

  /** Writes retention_class and retain_until for ordinary conversations and runs, from the current policy. */
  private async stamp(scope: Scope, policy: RetentionPolicy, tx: Db) {
    // A single cursor keeps one snapshot. Carry the last thread over the page boundary so its
    // activity and controlled turns are always considered together, even for very long threads.
    await tx.query(
      `DECLARE retention_rows NO SCROLL CURSOR FOR
         SELECT kind, id, data->>'actorId' AS "actorId", data->>'createdAt' AS "createdAt",
                CASE kind WHEN 'conversation' THEN id ELSE data->>'conversationId' END AS "conversationId",
                data->>'preset' AS preset, data->>'private'='true' AS private, data->>'profile' AS profile,
                retention_class,retain_until
         FROM records WHERE workspace=$1 AND tenant=$2 AND kind IN ('conversation','run')
         ORDER BY "conversationId"`,
      [scope.workspace, scope.tenant],
    );
    const preferences = new Map<string, RecordData>(
      (await this.c.store.list('retention-preference', scope, tx)).map(p => [p.actorId, p]),
    );
    let rows: RecordData[] = [];
    for (;;) {
      const page = await tx.query('FETCH FORWARD 4096 FROM retention_rows');
      if (!page.rows.length) break;
      const last = page.rows.at(-1)!.conversationId;
      const carry = rows.length;
      rows.push(...page.rows);
      let end = rows.length;
      while (end > carry && rows[end - 1].conversationId === last) end--;
      if (end === carry && rows[0].conversationId === last) continue;
      if (end > 0) await this.stampThreads(scope, policy, preferences, tx, rows.splice(0, end));
    }
    await tx.query('CLOSE retention_rows');
    if (rows.length) await this.stampThreads(scope, policy, preferences, tx, rows);
  }

  private async stampThreads(
    scope: Scope,
    policy: RetentionPolicy,
    preferences: Map<string, RecordData>,
    tx: Db,
    rows: RecordData[],
  ) {
    const current = new Map(rows.map(row => [row.id, row]));
    const controlled = new Set(
      rows.filter(r => r.kind === 'run' && r.profile !== 'ordinary').map(r => r.conversationId),
    );
    // A formerly ordinary thread may now contain evidence. Remove even its future deadlines.
    const clear = rows.filter(row => row.retain_until && controlled.has(row.conversationId)).map(row => row.id);
    if (clear.length)
      await tx.query(
        `UPDATE records SET retention_class=NULL,retain_until=NULL
         WHERE workspace=$1 AND tenant=$2 AND kind IN ('conversation','run') AND id=ANY($3)`,
        [scope.workspace, scope.tenant, clear],
      );

    const stamps = computeStamps(
      rows.filter(r => r.kind === 'conversation'),
      rows.filter(r => r.kind === 'run' && r.profile === 'ordinary'),
      policy,
      preferences,
      controlled,
    ).filter(stamp => {
      const row = current.get(stamp.id)!;
      return (
        row.retention_class !== stamp.retentionClass || row.retain_until?.getTime() !== stamp.retainUntil.getTime()
      );
    });
    if (!stamps.length) return;
    await tx.query(
      `UPDATE records r SET retention_class=v.c, retain_until=v.t
       FROM unnest($2::text[],$3::text[],$4::timestamptz[]) AS v(i,c,t)
       WHERE r.workspace=$1 AND r.id=v.i AND r.kind IN ('conversation','run')
         AND (r.retain_until IS DISTINCT FROM v.t OR r.retention_class IS DISTINCT FROM v.c)`,
      [
        scope.workspace,
        stamps.map(s => s.id),
        stamps.map(s => s.retentionClass),
        stamps.map(s => s.retainUntil.toISOString()),
      ],
    );
  }
}

/** Pure: which class and expiry each ordinary conversation and run gets. Chats count from the last activity. */
export function computeStamps(
  conversations: RecordData[],
  runs: RecordData[],
  policy: RetentionPolicy,
  preferences: Map<string, RecordData>,
  controlled: Set<string>,
): Stamp[] {
  const stamps: Stamp[] = [];
  const byConversation = new Map<string, RecordData[]>();
  for (const run of runs) {
    const group = byConversation.get(run.conversationId);
    if (group) group.push(run);
    else byConversation.set(run.conversationId, [run]);
  }
  const agentMs = policy.agentRun.defaultDays * DAY;
  for (const conversation of conversations) {
    // A conversation that spawned a controlled run keeps that run's evidence; it is never stamped for expiry.
    if (controlled.has(conversation.id)) continue;
    const own = byConversation.get(conversation.id) ?? [];
    const chatMs = conversation.private
      ? PRIVATE_RECORD_MS
      : effectiveChatDays(policy, preferences.get(conversation.actorId)) * DAY;
    let onlyAgents = own.length > 0;
    let lastChat = Date.parse(conversation.createdAt);
    for (const run of own) {
      if (run.preset === 'agent') continue;
      onlyAgents = false;
      lastChat = Math.max(lastChat, Date.parse(run.createdAt));
    }
    let until = lastChat + (onlyAgents ? agentMs : chatMs);
    for (const run of own) {
      const agent = run.preset === 'agent';
      const deadline = agent ? Date.parse(run.createdAt) + agentMs : lastChat + chatMs;
      stamps.push(stamp(run.id, agent ? 'agent-run' : 'chat', deadline));
      until = Math.max(until, deadline);
    }
    stamps.push(stamp(conversation.id, onlyAgents ? 'agent-run' : 'chat', until));
  }
  return stamps;
}

const stamp = (id: string, retentionClass: string, time: number): Stamp => ({
  id,
  retentionClass,
  retainUntil: new Date(time),
});
