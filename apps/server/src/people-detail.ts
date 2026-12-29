import { eventTypesWhere } from '@pin/core/events';
import { periodEnd, periodStart } from './budget-period.ts';
import { layerSpend, periodSettings, policyId, primaryTeam } from './budget-layers.ts';
import type { Context } from './context.ts';
import { isLinkedMembership, personIdOf } from './memberships.ts';
import { effectiveGrants, groupsOfPerson } from './person-groups.ts';
import { requireValue, type Actor, type RecordData } from './store.ts';

// Administration events about one person (`person` in the event catalog). Summaries use allowlisted fields.
const eventTypes = eventTypesWhere(spec => spec.person === true);

/** Everything the person's detail view shows. Never chat content: records and events are chosen by field. */
export async function personDetail(c: Context, actor: Actor, userId: string) {
  const user = await c.store.get('user', userId, actor);
  requireValue(user && user.kind !== 'api', 'Person not found', 404);
  const [teams, budget, devices, delegations, events, groups] = await Promise.all([
    teamsOf(c, actor, userId),
    budgetOf(c, actor, userId),
    devicesOf(c, actor, userId),
    delegationsOf(c, actor, userId),
    recentChanges(c, actor, userId),
    groupsOfPerson(c.store, actor, userId),
  ]);
  const effective = effectiveGrants(user, groups);
  return { person: personView(user), ...teams, budget, devices, delegations, events, groups, effective };
}

function personView(user: RecordData) {
  return {
    id: user.id,
    name: user.name,
    role: user.role,
    roles: user.roles ?? [],
    adminAreas: user.adminAreas ?? [],
    active: Boolean(user.active),
    scimManaged: Boolean(user.scimManaged),
    linked: isLinkedMembership(user),
    personId: personIdOf(user),
    homeWorkspace: user.homeWorkspace ?? null,
    addedAt: user.addedAt ?? null,
  };
}

async function teamsOf(c: Context, actor: Actor, userId: string) {
  const membership = await c.store.get('team-membership', `membership:${userId}`, actor);
  const teams = [];
  for (const id of (membership?.teamIds ?? []) as string[]) {
    const team = await c.store.get('team', id, actor);
    if (team) teams.push({ id, name: team.name as string });
  }
  return { teams, primaryTeamId: (await primaryTeam(c.store, actor, userId)) ?? null };
}

async function budgetOf(c: Context, actor: Actor, userId: string) {
  const now = c.budget.now();
  const settings = await periodSettings(c.store, actor);
  const [start, end] = [periodStart(now, settings), periodEnd(now, settings)];
  const policy = await c.store.get('budget-policy', policyId('user', userId), actor);
  const layer = { scope: 'user' as const, subjectId: userId, capUsd: 0, periodStart: start, periodEnd: end };
  const spend = await layerSpend(c.store.pool, actor, layer);
  return {
    capUsd: (policy?.capUsd as number | null) ?? null,
    ...spend,
    periodStart: start.toISOString(),
    periodEnd: end.toISOString(),
  };
}

async function ownedBy(c: Context, actor: Actor, kind: string, userId: string) {
  const result = await c.store.pool.query(
    `SELECT data FROM records WHERE kind=$1 AND workspace=$2 AND tenant=$3 AND data->>'actorId'=$4 ORDER BY id`,
    [kind, actor.workspace, actor.tenant, userId],
  );
  return result.rows.map(r => r.data as RecordData).filter(r => !r.revoked);
}

async function devicesOf(c: Context, actor: Actor, userId: string) {
  return (await ownedBy(c, actor, 'device', userId)).map(d => ({ id: d.id, name: d.name, createdAt: d.createdAt }));
}

async function delegationsOf(c: Context, actor: Actor, userId: string) {
  const owned = await ownedBy(c, actor, 'delegation', userId);
  const live = owned.filter(d => d.kind !== 'schedule' && d.expiresAt > Date.now());
  return Promise.all(
    live.map(async d => ({
      id: d.id,
      clientName: ((await c.store.get('user', d.clientId, actor))?.name as string) ?? d.clientId,
      scopes: d.scopes as string[],
      expiresAt: d.expiresAt as number,
    })),
  );
}

async function recentChanges(c: Context, actor: Actor, userId: string) {
  const rows = (
    await c.store.pool.query(
      `SELECT seq, actor_id, type, data, created_at FROM events
        WHERE workspace=$1 AND type = ANY($2)
          AND (data->>'userId'=$3 OR (type='budget.policy-set' AND data->>'subjectId'=$3 AND data->>'scope'='user'))
        ORDER BY seq DESC LIMIT 20`,
      [actor.workspace, eventTypes, userId],
    )
  ).rows;
  const names = new Map<string, string>();
  for (const id of new Set<string>(rows.map(r => r.actor_id))) {
    names.set(id, ((await c.store.get('user', id, actor))?.name as string) ?? id);
  }
  return rows.map(r => ({
    seq: Number(r.seq),
    at: (r.created_at as Date).toISOString(),
    type: r.type as string,
    actorId: r.actor_id as string,
    actorName: names.get(r.actor_id)!,
    summary: summarize(r.type, r.data),
    ...(typeof r.data.reason === 'string' && { reason: r.data.reason }),
  }));
}

const list = (items: unknown) => (Array.isArray(items) && items.length ? items.join(', ') : 'none');

function summarize(type: string, data: RecordData) {
  switch (type) {
    case 'user.deactivated':
      return 'Deactivated';
    case 'user.reactivated':
      return 'Reactivated';
    case 'user.roles-changed':
      return `Duty roles changed to ${list(data.roles)}`;
    case 'user.admin-areas-changed':
      return `Administration areas changed to ${list(data.areas)}`;
    case 'membership.added':
      return `Added to this workspace as ${data.role}`;
    case 'membership.removed':
      return 'Membership ended';
    case 'team.membership-set':
      return `Teams changed (${Array.isArray(data.teamIds) ? data.teamIds.length : 0})`;
    case 'budget.policy-set':
      return data.capUsd === null ? 'Personal budget cap removed' : `Personal budget cap set to $${data.capUsd}`;
    default:
      return type;
  }
}
