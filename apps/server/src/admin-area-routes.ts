import { z } from 'zod';
import { adminWriter } from './admin-guard.ts';
import { adminAreas, areasOf, type AdminArea } from './admin-areas.ts';
import type { Context } from './context.ts';
import { requireValue, type Actor, type Db } from './store.ts';

const areasShape = { areas: z.array(z.enum(adminAreas)).max(adminAreas.length) };

export function adminAreaRoutes(c: Context) {
  c.app.put('/api/v1/admin/people/:userId/admin-areas', async req => {
    // Full administrators only: assigning areas is the one thing an area can never grant.
    const { actor, body } = await adminWriter(c, req, areasShape);
    return c.store.exclusive(tx => assignAreas(c, actor, c.params(req).userId, body.areas, body.reason, tx));
  });
}

async function assignAreas(c: Context, actor: Actor, userId: string, wanted: AdminArea[], reason: string, tx: Db) {
  requireValue(userId !== actor.id, 'You cannot change your own administration areas', 409);
  const user = await c.store.get('user', userId, actor, tx);
  requireValue(user && user.kind !== 'api' && user.workspace === actor.workspace, 'Member not found', 404);
  requireValue(user.active, 'This person is not active', 409);
  requireValue(user.role !== 'admin', 'A full administrator already holds every area', 409);
  const areas = adminAreas.filter(area => wanted.includes(area));
  const previous = areasOf(user);
  await c.store.put('user', { ...user, adminAreas: areas }, actor, tx);
  await c.store.event(actor, 'user.admin-areas-changed', { userId, previous, areas, reason }, undefined, tx);
  return { id: userId, adminAreas: areas };
}
