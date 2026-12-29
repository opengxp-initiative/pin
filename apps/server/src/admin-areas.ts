import { adminAreas, type AdminArea } from '@pin/core';
import { requireValue, type RecordData } from './store.ts';

/**
 * Scoped administration. A full administrator (`role: 'admin'`) holds every area; anyone else holds the areas on their
 * own user record, read by the server on every request. Areas grant administration of settings only, never chats,
 * and only a full administrator assigns them, so an area holder cannot widen their own authority.
 */
export { adminAreas, type AdminArea };

export const holdsArea = (actor: RecordData, area: AdminArea) =>
  actor.role === 'admin' || Boolean(actor.adminAreas?.includes(area));

/** A signed-in person (not an app or device) who is a full administrator, or holds `area` when one is given. */
export function requireAdministrator(actor: RecordData, area?: AdminArea) {
  const allowed = area ? holdsArea(actor, area) : actor.role === 'admin';
  requireValue(actor.credentialKind === 'session' && allowed, 'Administrator session required', 403);
}

/** The areas a user record holds, ignoring anything that is not a known area. */
export const areasOf = (user: RecordData): AdminArea[] =>
  (user.adminAreas ?? []).filter((area: string): area is AdminArea => adminAreas.includes(area as AdminArea));
