import { z } from 'zod';
import { adminReader, adminWriter } from './admin-guard.ts';
import { Context } from './context.ts';
import { id, requireValue, type Actor, type Db } from './store.ts';

const teamName = z.string().trim().min(1).max(80);

/**
 * Teams are workspace records; membership is assigned only by administrators. A person may belong to several
 * teams, and exactly one team's budget applies to them: the primary team (see budget-layers `primaryTeam`).
 * Teams cannot be deleted in this release; a team that no longer applies is emptied and its cap removed.
 */
export function teamRoutes(c: Context) {
  const app = c.app;
  app.get('/api/v1/admin/teams', async req => teamList(c, await adminReader(c, req, 'budgets')));
  app.post('/api/v1/admin/teams', async req => {
    const { actor, body } = await adminWriter(c, req, { name: teamName }, 'budgets');
    const team = { id: id(), name: body.name, createdAt: new Date().toISOString(), createdBy: actor.id };
    await c.store.transaction(async tx => {
      await c.store.put('team', team, actor, tx);
      await c.store.event(
        actor,
        'team.created',
        { teamId: team.id, name: team.name, reason: body.reason },
        undefined,
        tx,
      );
    });
    return team;
  });
  app.put('/api/v1/admin/teams/:id', async req => {
    const { actor, body } = await adminWriter(c, req, { name: teamName }, 'budgets');
    return c.store.transaction(async tx => {
      const team = await c.store.get('team', c.params(req).id, actor, tx);
      requireValue(team, 'Team not found', 404);
      const previous = team.name;
      team.name = body.name;
      await c.store.put('team', team, actor, tx);
      await c.store.event(
        actor,
        'team.renamed',
        { teamId: team.id, previous, name: body.name, reason: body.reason },
        undefined,
        tx,
      );
      return team;
    });
  });
  app.put('/api/v1/admin/members/:userId/teams', async req => {
    const { actor, body } = await adminWriter(
      c,
      req,
      {
        teamIds: z.array(z.string().max(100)).max(50),
        primaryTeamId: z.string().max(100).optional(),
      },
      'budgets',
    );
    return c.store.transaction(tx => assignTeams(c, actor, c.params(req).userId, body, tx));
  });
}

export async function assignTeams(
  c: Context,
  actor: Actor,
  userId: string,
  body: { teamIds: string[]; primaryTeamId?: string; reason: string },
  tx: Db,
) {
  const user = await c.store.get('user', userId, actor, tx);
  requireValue(user && user.kind !== 'api', 'Member not found', 404);
  const teamIds = [...new Set(body.teamIds)];
  for (const teamId of teamIds) requireValue(await c.store.get('team', teamId, actor, tx), 'Team not found', 404);
  requireValue(
    !body.primaryTeamId || teamIds.includes(body.primaryTeamId),
    'The primary team must be one of the teams',
  );
  const membership = {
    id: `membership:${userId}`,
    userId,
    teamIds,
    primaryTeamId: body.primaryTeamId ?? teamIds[0] ?? null,
  };
  await c.store.put('team-membership', membership, actor, tx);
  await c.store.event(actor, 'team.membership-set', { ...membership, reason: body.reason }, undefined, tx);
  return membership;
}

/** Teams with their members, for the administration view. */
export async function teamList(c: Context, actor: Actor) {
  const [teams, memberships] = await Promise.all([c.store.list('team', actor), c.store.list('team-membership', actor)]);
  return teams.map(team => ({
    id: team.id,
    name: team.name,
    memberIds: memberships.filter(m => m.teamIds.includes(team.id)).map(m => m.userId),
  }));
}
