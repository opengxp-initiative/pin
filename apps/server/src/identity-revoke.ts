import type { Context } from './context.ts';
import type { Db, RecordData, Scope } from './store.ts';
import { pauseSchedule } from './schedule-worker.ts';
import { isLinkedMembership, membershipsOf } from './memberships.ts';

export type Revoked = {
  credentials: number;
  delegations: number;
  grants: number;
  confirmations: number;
  schedulesPaused: number;
};

/** Record kinds and the field naming their person. Fixed here because they become SQL (indexed by migration 0015). */
const owned = {
  credential: 'actorId',
  delegation: 'actorId',
  grant: 'actorId',
  'fresh-ticket': 'actorId',
  'oidc-code': 'userId',
} as const;

/**
 * Ends what a person can still do: every credential (web and desktop sessions, paired devices, API delegations,
 * schedule credentials), delegations, folder grants, pending step-up tickets and sign-in codes, and pauses the
 * schedules they own. Records and the Trail stay. Pin stores no IdP refresh tokens, so there are none to revoke.
 * Runs inside the caller's exclusive transaction, so a deactivation and its revocations commit together.
 */
export async function revokeUserAccess(c: Context, scope: Scope, userId: string, reason: string, tx: Db) {
  const mark = { revoked: true, revokedReason: reason };
  const spent = { status: 'revoked' };
  const pending = (r: RecordData) => r.status === 'pending';
  const result: Revoked = {
    credentials: await revokeOwned(c, scope, 'credential', userId, mark, tx),
    delegations: await revokeOwned(c, scope, 'delegation', userId, mark, tx),
    grants: await revokeOwned(c, scope, 'grant', userId, mark, tx),
    confirmations:
      (await revokeOwned(c, scope, 'fresh-ticket', userId, spent, tx, pending)) +
      (await revokeOwned(c, scope, 'oidc-code', userId, spent, tx, pending)),
    schedulesPaused: 0,
  };
  for (const head of await c.store.list('schedule', scope, tx)) {
    if (head.ownerId !== userId || head.status !== 'active') continue;
    await pauseSchedule(c, scope, head.id, 'owner-left', tx);
    result.schedulesPaused++;
  }
  return result;
}

/**
 * The person was deactivated in their home workspace (SCIM leaver): every other membership loses its sessions,
 * delegations, grants and running schedules, and each workspace's own Trail records why. The membership records
 * stay active, so reactivating the person restores them (never the revoked credentials).
 */
export async function suspendMemberships(c: Context, tenant: string, personId: string, by: string, tx: Db) {
  let suspended = 0;
  for (const m of await membershipsOf(c.store, tenant, personId, tx)) {
    if (!isLinkedMembership(m.user) || !m.user.active) continue;
    const scope = { workspace: m.workspace, tenant };
    const revoked = await revokeUserAccess(c, scope, m.user.id, 'person-deactivated', tx);
    await c.store.event(
      { id: by, workspace: m.workspace },
      'membership.suspended',
      { userId: m.user.id, personId, homeWorkspace: m.user.homeWorkspace, revoked },
      undefined,
      tx,
    );
    suspended++;
  }
  return suspended;
}

/**
 * Revokes the live human sessions of one IdP login: by `sid` when given, else every session of the subject.
 * A sign-in that switched workspace keeps its origin (`signedInWorkspace`), so its session elsewhere in the tenant
 * ends too, and that workspace's Trail records it.
 */
export async function revokeIdpSessions(
  c: Context,
  scope: Scope,
  login: { provider: string; issuer: string; sub?: string; sid?: string },
  reason: string,
) {
  const rows = (
    await c.store.pool.query(
      `SELECT workspace, data FROM records WHERE kind='credential' AND tenant=$2 AND data->>'kind'='session'
         AND coalesce(data->>'signedInWorkspace', workspace)=$1
         AND data->>'provider'=$3 AND ($4::text IS NULL OR data->>'sid'=$4) AND ($5::text IS NULL OR data->>'sub'=$5)
         AND NOT coalesce((data->>'revoked')::boolean, false)`,
      [scope.workspace, scope.tenant, login.provider, login.sid ?? null, login.sub ?? null],
    )
  ).rows as { workspace: string; data: RecordData }[];
  // Sessions from before issuers were recorded match on provider alone; the provider pins one issuer per workspace.
  const matching = rows.filter(
    r => r.data.issuer === login.issuer || (!r.data.issuer && r.workspace === scope.workspace),
  );
  await c.store.transaction(async tx => {
    for (const { workspace, data } of matching) {
      const at = { workspace, tenant: scope.tenant };
      await c.store.put('credential', { ...data, revoked: true, revokedReason: reason }, at, tx);
      if (workspace !== scope.workspace)
        await c.store.event(
          { id: data.actorId, workspace },
          'auth.session-ended',
          { reason, method: 'oidc' },
          undefined,
          tx,
        );
    }
  });
  return matching.length;
}

async function revokeOwned(
  c: Context,
  scope: Scope,
  kind: keyof typeof owned,
  userId: string,
  mark: RecordData,
  tx: Db,
  also: (record: RecordData) => boolean = () => true,
) {
  const rows = (
    await tx.query(
      `SELECT data FROM records WHERE kind=$1 AND workspace=$2 AND tenant=$3 AND data->>'${owned[kind]}'=$4`,
      [kind, scope.workspace, scope.tenant, userId],
    )
  ).rows.map(r => r.data as RecordData);
  let count = 0;
  for (const record of rows) {
    if (record.revoked || record.status === 'revoked' || !also(record)) continue;
    await c.store.put(kind, { ...record, ...mark }, scope, tx);
    count++;
  }
  return count;
}
