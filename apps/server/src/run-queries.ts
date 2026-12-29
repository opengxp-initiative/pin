import { activeRunStatuses } from '@pin/core';
import type { Actor, Db, RecordData, Scope, Store } from './store.ts';

/** A replica can retain a cached key after erasure. Admission checks the row under the Trail lock. */
export async function conversationOpen(client: Db, scope: Scope, id: string) {
  const open = await client.query(
    `SELECT 1 FROM records r WHERE r.kind='conversation' AND r.workspace=$1 AND r.tenant=$2 AND r.id=$3
     AND NOT EXISTS (SELECT 1 FROM content_keys k WHERE k.workspace=$1 AND k.tenant=$2
       AND k.conversation_id=$3 AND k.destroyed_at IS NOT NULL)`,
    [scope.workspace, scope.tenant, id],
  );
  return open.rowCount === 1;
}

/** Restrict titles before decrypting. Private chats can only be opened individually. */
export async function visibleConversations(store: Store, actor: Actor, id?: string) {
  const { rows } = await store.pool.query(
    `SELECT data FROM records WHERE kind='conversation' AND workspace=$1 AND tenant=$2
     AND (data->>'actorId'=$3 OR (data->'reviewers') @> jsonb_build_array($3::text))
     AND CASE WHEN $4::text IS NULL THEN data->>'private' IS DISTINCT FROM 'true' ELSE id=$4 END
     ORDER BY id`,
    [actor.workspace, actor.tenant, actor.id, id],
  );
  return store.openMany(
    'conversation',
    rows.map(row => row.data),
    actor.workspace,
  );
}

/** Sealed rows for the conversation. Filter for the caller's authority before opening any fields. */
export async function conversationRuns(store: Store, scope: Scope, id: string): Promise<RecordData[]> {
  const { rows } = await store.pool.query(
    `SELECT data FROM records WHERE kind='run' AND workspace=$1 AND tenant=$2
     AND data->>'conversationId'=$3 ORDER BY data->>'createdAt', id`,
    [scope.workspace, scope.tenant, id],
  );
  return rows.map(row => row.data);
}

/** Check the latest completed turn before loading session history. Never skip over a config change. */
export async function previousTurn(store: Store, actor: Actor, run: RecordData): Promise<RecordData | undefined> {
  const { rows } = await store.pool.query(
    `SELECT data FROM records WHERE kind='run' AND workspace=$1 AND tenant=$2
     AND data->>'conversationId'=$3 AND data->>'actorId'=$4
     AND data->>'status'='completed' AND (data->>'createdAt', id) < ($6, $5)
     ORDER BY data->>'createdAt' DESC, id DESC LIMIT 1`,
    [actor.workspace, actor.tenant, run.conversationId, actor.id, run.id, run.createdAt],
  );
  return rows[0]?.data;
}

/** MCP and the agent history screens only need the newest page of the caller's own runs. */
export async function recentRuns(store: Store, actor: Actor, limit: number, agent?: 'all' | { id: string }) {
  const { rows } = await store.pool.query(
    `SELECT data FROM records WHERE kind='run' AND workspace=$1 AND tenant=$2
     AND data->>'actorId'=$3 AND data->>'workspace'=$1 AND data->>'private' IS DISTINCT FROM 'true'
     AND (NOT $4::boolean OR data->'agent'->>'id' IS NOT NULL)
     AND ($5::text IS NULL OR data->'agent'->>'id'=$5)
     ORDER BY data->>'createdAt' DESC, id LIMIT $6`,
    [actor.workspace, actor.tenant, actor.id, Boolean(agent), agent === 'all' ? null : agent?.id, limit],
  );
  return store.openMany(
    'run',
    rows.map(row => row.data),
    actor.workspace,
  );
}

export async function assignedRuns(store: Store, actor: Actor) {
  const { rows } = await store.pool.query(
    `SELECT data FROM records WHERE kind='run' AND workspace=$1 AND tenant=$2
     AND data->>'mode'<>'chat' AND (data->'reviewers') @> jsonb_build_array($3::text) ORDER BY id`,
    [actor.workspace, actor.tenant, actor.id],
  );
  return store.openMany(
    'run',
    rows.map(row => row.data),
    actor.workspace,
  );
}

export async function scheduleActive(store: Store, scope: Scope, scheduleId: string) {
  const result = await store.pool.query(
    `SELECT 1 FROM records WHERE kind='run' AND workspace=$1 AND tenant=$2
     AND data->'schedule'->>'id'=$3 AND data->>'status'=ANY($4) LIMIT 1`,
    [scope.workspace, scope.tenant, scheduleId, activeRunStatuses],
  );
  return result.rowCount === 1;
}
