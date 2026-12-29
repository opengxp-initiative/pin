import { holdsArea } from './admin-areas.ts';
import { grantsAnything, grantsAreas, type Grants } from './group-grants.ts';
import { hasRules } from './group-policy.ts';
import type { Group } from './group-store.ts';
import { requireValue, type Actor } from './store.ts';

/**
 * Who may change a group, beyond holding the people area (checked by the route). Only a full administrator touches a
 * group that grants administration areas, since areas are the one thing an area holder can never hand out. Anyone
 * else may not widen their own authority: no joining a granting group, no changing the grants of their own group.
 */
export function requireMayManage(actor: Actor, group: Group, nextGrants?: Grants) {
  const full = actor.role === 'admin';
  requireValue(
    full || (!grantsAreas(group.grants) && !grantsAreas(nextGrants)),
    'Only a full administrator changes a group that grants administration areas',
    403,
  );
}

export function requireNotOwnGrants(actor: Actor, group: Group) {
  requireValue(
    actor.role === 'admin' || !group.members.includes(actor.id),
    'You cannot change the grants of a group you belong to',
    403,
  );
}

export function requireNotJoiningSelf(actor: Actor, group: Group, added: string[]) {
  requireValue(
    actor.role === 'admin' || !grantsAnything(group.grants) || !added.includes(actor.id),
    'You cannot add yourself to a group that grants duties or areas',
    403,
  );
}

/** Name and members of a provisioned group come from the identity provider; Pin sets only its grants. */
export function requireManual(group: Group, what: string) {
  requireValue(group.source === 'manual', `${what} of this group come from your identity provider`, 409);
}

/**
 * A group with policy rules narrows what its members may use, so leaving it widens their access. Changing its
 * members or deleting it needs the models area, and nobody but a full administrator takes themselves out of it.
 */
export function requireMayChangeRuleMembers(actor: Actor, group: Group, removed: string[] = []) {
  if (!hasRules(group.policy)) return;
  requireValue(holdsArea(actor, 'models'), 'This group sets model and tool rules; the models area is needed', 403);
  requireValue(
    actor.role === 'admin' || !removed.includes(actor.id),
    'You cannot take yourself out of a group that narrows your model and tool access',
    403,
  );
}
