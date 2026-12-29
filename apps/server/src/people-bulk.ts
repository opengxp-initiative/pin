import { z } from 'zod';
import { holdsArea } from './admin-areas.ts';
import { dutyRoles } from './duties.ts';
import type { Context } from './context.ts';
import { deactivate, reactivate } from './person-admin.ts';
import { assignRoles } from './retention-routes.ts';
import { assignTeams } from './teams.ts';
import { requireValue, type Actor, type Db } from './store.ts';

export const bulkActions = ['deactivate', 'reactivate', 'set-duties', 'add-to-team', 'remove-from-team'] as const;
export type BulkAction = (typeof bulkActions)[number];

export const bulkShape = {
  action: z.enum(bulkActions),
  userIds: z.array(z.string().min(1).max(200)).min(1).max(200),
  roles: z.array(z.enum(dutyRoles)).max(dutyRoles.length).optional(),
  teamId: z.string().min(1).max(100).optional(),
};
export type BulkBody = { action: BulkAction; userIds: string[]; roles?: string[]; teamId?: string; reason: string };

export interface BulkResult {
  id: string;
  ok: boolean;
  error?: string;
}

/** Team changes belong to the budgets area; everything else to people. Read before the body is validated. */
export const bulkArea = (raw: Record<string, unknown>) =>
  raw.action === 'add-to-team' || raw.action === 'remove-from-team' ? ('budgets' as const) : ('people' as const);

/**
 * Applies one action to each person with the same rules and events as the single-person routes. Each person is its
 * own transaction, so one refusal never undoes the others; the batch is then recorded once.
 */
export async function runBulk(c: Context, actor: Actor, body: BulkBody) {
  requireValue(body.action !== 'set-duties' || body.roles, 'Choose the duty roles to set');
  if (body.action === 'add-to-team' || body.action === 'remove-from-team') {
    requireValue(body.teamId, 'Choose a team');
    requireValue(await c.store.get('team', body.teamId, actor), 'Team not found', 404);
  }
  const results: BulkResult[] = [];
  for (const id of new Set(body.userIds)) {
    try {
      await c.store.exclusive(tx => applyTo(c, actor, body, id, tx));
      results.push({ id, ok: true });
    } catch (error: any) {
      const known = error?.statusCode >= 400 && error.statusCode < 500;
      results.push({ id, ok: false, error: known ? error.message : 'This change could not be made' });
    }
  }
  const failed = results.filter(r => !r.ok).length;
  const details = {
    action: body.action,
    count: results.length,
    succeeded: results.length - failed,
    failed,
    ...(body.roles && { roles: body.roles }),
    ...(body.teamId && { teamId: body.teamId }),
    reason: body.reason,
  };
  await c.store.event(actor, 'admin.bulk-change', details);
  return { results };
}

function applyTo(c: Context, actor: Actor, body: BulkBody, userId: string, tx: Db): Promise<unknown> {
  switch (body.action) {
    case 'deactivate':
      return deactivate(c, actor, userId, body.reason, tx);
    case 'reactivate':
      return reactivate(c, actor, userId, body.reason, tx);
    case 'set-duties':
      return setDuties(c, actor, userId, body, tx);
    default:
      return changeTeam(c, actor, userId, body, tx);
  }
}

async function setDuties(c: Context, actor: Actor, userId: string, body: BulkBody, tx: Db) {
  // An area holder never hands themselves a duty; a full administrator cannot hold one anyway.
  requireValue(actor.role === 'admin' || userId !== actor.id, 'You cannot change your own roles', 409);
  return assignRoles(c, actor, userId, { roles: body.roles as any, reason: body.reason }, tx);
}

async function changeTeam(c: Context, actor: Actor, userId: string, body: BulkBody, tx: Db) {
  requireValue(holdsArea(actor, 'budgets'), 'Budgets administration required', 403);
  const current = await c.store.get('team-membership', `membership:${userId}`, actor, tx);
  const had: string[] = current?.teamIds ?? [];
  const adding = body.action === 'add-to-team';
  if (adding === had.includes(body.teamId!)) return;
  const teamIds = adding ? [...had, body.teamId!] : had.filter(id => id !== body.teamId);
  const keep = teamIds.includes(current?.primaryTeamId) ? current!.primaryTeamId : undefined;
  return assignTeams(c, actor, userId, { teamIds, primaryTeamId: keep, reason: body.reason }, tx);
}
