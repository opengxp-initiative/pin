import { adminAreas, type AdminArea } from './admin-areas.ts';
import { dutyRoles, type Duty } from './duties.ts';
import type { Db, RecordData, Scope, Store } from './store.ts';

export type Grants = { roles?: Duty[]; adminAreas?: AdminArea[] };

/**
 * The user record with its effective duties and areas: its own plus every grant of the live groups in its workspace
 * that list it as a member. Read from the database on every request, so a change applies to the next request.
 * Separation of duties: a full administrator gains no duty from a group, as no duty is assigned to one directly.
 * Groups never carry the base role, so they can never make anyone a full administrator.
 */
export async function withGroupGrants(store: Store, scope: Scope, user: RecordData): Promise<RecordData> {
  if (user.kind === 'api') return user;
  const granted = await groupGrantsOf(store, scope, user.id);
  if (!granted.length) return user;
  const roles = user.role === 'admin' ? [] : granted.flatMap(g => g.roles ?? []);
  const areas = granted.flatMap(g => g.adminAreas ?? []);
  return {
    ...user,
    roles: dutyRoles.filter(duty => (user.roles ?? []).includes(duty) || roles.includes(duty)),
    adminAreas: adminAreas.filter(area => (user.adminAreas ?? []).includes(area) || areas.includes(area)),
  };
}

/** The grants of every live group in the workspace that lists `userId`. Served by the GIN index of migration 0021. */
export async function groupGrantsOf(store: Store, scope: Scope, userId: string, client: Db = store.pool) {
  const { rows } = await client.query(
    `SELECT data->'grants' AS grants FROM records
      WHERE kind='group' AND workspace=$1 AND tenant=$2 AND data->'members' @> $3::jsonb AND NOT data ? 'deletedAt'`,
    [scope.workspace, scope.tenant, JSON.stringify([userId])],
  );
  return rows.map(row => (row.grants ?? {}) as Grants);
}

export const grantsAreas = (grants?: Grants) => Boolean(grants?.adminAreas?.length);
export const grantsAnything = (grants?: Grants) => Boolean(grants?.roles?.length || grants?.adminAreas?.length);

/** Everyone listed in a live group of the workspace that grants `duty`. */
export async function membersOfGroupsGranting(store: Store, scope: Scope, duty: Duty) {
  const { rows } = await store.pool.query(
    `SELECT data->'members' AS members FROM records
      WHERE kind='group' AND workspace=$1 AND tenant=$2 AND data->'grants'->'roles' ? $3 AND NOT data ? 'deletedAt'`,
    [scope.workspace, scope.tenant, duty],
  );
  return new Set<string>(rows.flatMap(row => (row.members ?? []) as string[]));
}
