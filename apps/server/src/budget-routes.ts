import { z } from 'zod';
import type { FastifyRequest } from 'fastify';
import { purposes } from '@pin/core';
import { adminReader, adminWriter } from './admin-guard.ts';
import { requireAdministrator } from './admin-areas.ts';
import {
  exhaustedMessage,
  layerSpend,
  periodSettings,
  policyId,
  resolveLayers,
  spentTotal,
  type Layer,
} from './budget-layers.ts';
import { Context } from './context.ts';
import { proofFields, proofOf } from './fresh-auth.ts';
import type { RunLifecycle } from './run-lifecycle.ts';
import { teamList } from './teams.ts';
import { requireValue, type Actor } from './store.ts';

const capBody = { capUsd: z.number().finite().min(0.01).max(1_000_000).nullable() };
const reservationRequest = z.object({
  actualUsd: z.number().finite().min(0).max(5),
  basis: z.string().min(3).max(500),
  reason: z.string().min(3).max(2000),
  ...proofFields,
});

/**
 * Administrator CRUD for the budget layers, reservation reconciliation, and the employee's own view. The Trail
 * records every change.
 */
export function budgetRoutes(c: Context, runs: RunLifecycle) {
  const app = c.app;
  app.get('/api/v1/budget/reservations', async req => c.budget.reservations(await budgetAdmin(c, req)));
  app.post('/api/v1/budget/reservations/:id/reconcile', async req => {
    const actor = await budgetAdmin(c, req);
    requireValue(actor.credentialKind === 'session', 'Administrator session required', 403);
    const body = reservationRequest.parse(c.body(req));
    await c.auth.requireFreshAuth(actor, proofOf(body), purposes.budgetReconcile(c.params(req).id));
    return c.budget.reconcile(c.params(req).id, body, actor, runId => runs.isActive(runId));
  });
  app.get('/api/v1/admin/budgets', async req => overview(c, await adminReader(c, req, 'budgets')));
  app.put('/api/v1/admin/budgets/:scope/:subjectId', async req => {
    const { actor, body } = await adminWriter(c, req, capBody, 'budgets');
    const { scope, subjectId } = z
      .object({ scope: z.enum(['workspace', 'team', 'user']), subjectId: z.string().min(1).max(100) })
      .parse(c.params(req));
    await requireSubject(c, actor, scope, subjectId);
    const key = policyId(scope, subjectId);
    return c.store.transaction(async tx => {
      const previous = (await c.store.get('budget-policy', key, actor, tx))?.capUsd ?? null;
      const policy = { id: key, scope, subjectId, capUsd: body.capUsd, updatedAt: new Date().toISOString() };
      await c.store.put('budget-policy', policy, actor, tx);
      await c.store.event(
        actor,
        'budget.policy-set',
        { scope, subjectId, capUsd: body.capUsd, previous, reason: body.reason },
        undefined,
        tx,
      );
      return policy;
    });
  });
  app.put('/api/v1/admin/budget-settings', async req => {
    const { actor, body } = await adminWriter(
      c,
      req,
      {
        resetDay: z.number().int().min(1).max(28),
        utcOffsetMinutes: z.number().int().min(-720).max(840),
      },
      'budgets',
    );
    const settings = { id: 'budget:settings', resetDay: body.resetDay, utcOffsetMinutes: body.utcOffsetMinutes };
    await c.store.transaction(async tx => {
      await c.store.put('budget-settings', settings, actor, tx);
      await c.store.event(actor, 'budget.settings-updated', { ...settings, reason: body.reason }, undefined, tx);
    });
    return settings;
  });
  app.get('/api/v1/me/budget', async req => myBudget(c, await c.auth.actor(req, 'runs:read')));
}

async function budgetAdmin(c: Context, req: FastifyRequest) {
  const actor = await c.auth.actor(req);
  requireAdministrator(actor, 'budgets');
  return actor;
}

async function requireSubject(c: Context, actor: Actor, scope: string, subjectId: string) {
  if (scope === 'workspace') return requireValue(subjectId === actor.workspace, 'Workspace not found', 404);
  const found = await c.store.get(scope === 'team' ? 'team' : 'user', subjectId, actor);
  requireValue(found && found.kind !== 'api', 'Budget subject not found', 404);
}

async function overview(c: Context, actor: Actor) {
  const { from, to } = await c.budget.period(actor);
  const row = async (scope: Layer['scope'], subjectId: string, label: string) => {
    const policy = await c.store.get('budget-policy', policyId(scope as 'user', subjectId), actor);
    const layer = { scope, subjectId, capUsd: 0, periodStart: from, periodEnd: to };
    const spend = await layerSpend(c.store.pool, actor, layer);
    return { scope, subjectId, label, capUsd: (policy?.capUsd as number | null) ?? null, ...spend };
  };
  const teams = await teamList(c, actor);
  return {
    settings: await periodSettings(c.store, actor),
    periodStart: from.toISOString(),
    periodEnd: to.toISOString(),
    workspace: await row('workspace', actor.workspace, 'Workspace'),
    teams: await Promise.all(teams.map(async team => ({ ...team, ...(await row('team', team.id, team.name)) }))),
    credential: await c.budget.status(actor),
  };
}

/**
 * The caller's own limits. A personal cap shows what the caller used; team and workspace layers show only what is
 * left, never anyone else's spend.
 */
async function myBudget(c: Context, actor: Actor) {
  const now = c.budget.now();
  const { layers } = await resolveLayers(c.store, actor, now, false);
  const out = [];
  for (const layer of layers) {
    const spent = spentTotal(await layerSpend(c.store.pool, actor, layer));
    const remainingUsd = Math.max(0, layer.capUsd - spent);
    out.push({
      scope: layer.scope,
      ...(layer.scope === 'user' && { capUsd: layer.capUsd, usedUsd: spent }),
      remainingUsd,
      exhausted: spent >= layer.capUsd,
      message: spent >= layer.capUsd ? exhaustedMessage(layer) : null,
    });
  }
  return { resetsAt: (await c.budget.period(actor)).to.toISOString(), layers: out };
}
