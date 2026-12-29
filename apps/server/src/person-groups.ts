import { adminAreas } from './admin-areas.ts';
import { dutyRoles } from './duties.ts';
import type { GroupRules } from './group-policy.ts';
import type { Actor, RecordData, Store } from './store.ts';

/** The live groups that list the person, with what each grants and the rules it sets. Names and grants only. */
export async function groupsOfPerson(store: Store, actor: Actor, userId: string) {
  const { rows } = await store.pool.query(
    `SELECT data FROM records
      WHERE kind='group' AND workspace=$1 AND tenant=$2 AND data->'members' @> $3::jsonb AND NOT data ? 'deletedAt'
      ORDER BY data->>'name', id`,
    [actor.workspace, actor.tenant, JSON.stringify([userId])],
  );
  return rows.map(({ data }) => ({
    id: data.id as string,
    name: data.name as string,
    source: data.source as string,
    grants: { roles: (data.grants?.roles ?? []) as string[], adminAreas: (data.grants?.adminAreas ?? []) as string[] },
    policy: (data.policy ?? null) as GroupRules | null,
  }));
}

/** Direct plus group grants; a full administrator gets no duty from a group (mirrors withGroupGrants). */
export function effectiveGrants(user: RecordData, groups: { grants: { roles: string[]; adminAreas: string[] } }[]) {
  const roles = user.role === 'admin' ? [] : groups.flatMap(g => g.grants.roles);
  const areas = groups.flatMap(g => g.grants.adminAreas);
  return {
    roles: dutyRoles.filter(duty => (user.roles ?? []).includes(duty) || roles.includes(duty)),
    adminAreas: adminAreas.filter(area => (user.adminAreas ?? []).includes(area) || areas.includes(area)),
  };
}
