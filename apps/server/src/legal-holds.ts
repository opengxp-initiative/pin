import { z } from 'zod';
import { Context } from './context.ts';
import { requireHumanWith } from './duties.ts';
import { id, requireValue, type Actor, type RecordData } from './store.ts';
import { proofFields, proofOf } from './fresh-auth.ts';
import { purposes } from '@pin/core';

const reason = z.string().min(3).max(2000);
const setBody = z
  .object({
    scope: z.discriminatedUnion('type', [
      z.object({ type: z.literal('workspace') }).strict(),
      z.object({ type: z.literal('user'), id: z.string().min(1).max(200) }).strict(),
      z.object({ type: z.literal('conversation'), id: z.string().min(1).max(200) }).strict(),
    ]),
    reason,
    ...proofFields,
  })
  .strict();
const liftBody = z.object({ reason, ...proofFields }).strict();

/** Legal holds suspend expiry. Only the legal role sets or lifts them; privacy, legal and admin may read the metadata. */
export function legalHoldRoutes(c: Context) {
  const { app, auth, store } = c;
  app.get('/api/v1/legal-holds', async req => {
    const actor = await auth.actor(req);
    requireHumanWith(actor, ['admin', 'legal', 'privacy'], 'Legal, privacy or administrator role required');
    return (await store.list('legal-hold', actor)).sort((a, b) => b.setAt.localeCompare(a.setAt)).map(view);
  });
  app.post('/api/v1/legal-holds', async req => {
    const actor = await auth.actor(req);
    requireHumanWith(actor, ['legal'], 'Legal role required');
    const body = setBody.parse(c.body(req));
    await auth.requireFreshAuth(actor, proofOf(body), purposes.legalHoldSet());
    return store.transaction(async tx => {
      await requireTarget(c, actor, body.scope);
      const hold = {
        id: id(),
        workspace: actor.workspace,
        scope: body.scope,
        reason: body.reason,
        active: true,
        setBy: actor.id,
        setAt: new Date().toISOString(),
      };
      await store.put('legal-hold', hold, actor, tx);
      await store.event(
        actor,
        'legal-hold.set',
        { holdId: hold.id, scope: hold.scope, reason: body.reason },
        undefined,
        tx,
      );
      return view(hold);
    });
  });
  app.delete('/api/v1/legal-holds/:id', async req => {
    const actor = await auth.actor(req);
    requireHumanWith(actor, ['legal'], 'Legal role required');
    const body = liftBody.parse(c.body(req));
    await auth.requireFreshAuth(actor, proofOf(body), purposes.legalHoldLift(c.params(req).id));
    return store.transaction(async tx => {
      const hold = await store.get('legal-hold', c.params(req).id, actor, tx);
      requireValue(hold, 'Legal hold not found', 404);
      requireValue(hold.active, 'Legal hold is already lifted', 409);
      const lifted = {
        ...hold,
        active: false,
        liftedBy: actor.id,
        liftedAt: new Date().toISOString(),
        liftReason: body.reason,
      };
      await store.put('legal-hold', lifted, actor, tx);
      await store.event(
        actor,
        'legal-hold.lifted',
        { holdId: hold.id, scope: hold.scope, reason: body.reason },
        undefined,
        tx,
      );
      return view(lifted);
    });
  });
}

/** A hold names something that exists in this workspace; it never reveals what that something contains. */
async function requireTarget(c: Context, actor: Actor, scope: z.infer<typeof setBody>['scope']) {
  if (scope.type === 'workspace') return;
  const target = await c.store.get(scope.type === 'user' ? 'user' : 'conversation', scope.id, actor);
  requireValue(target && target.workspace === actor.workspace, `${scope.type} not found in this workspace`, 404);
}

const view = ({ id, scope, reason, active, setBy, setAt, liftedBy, liftedAt, liftReason }: RecordData) => ({
  id,
  scope,
  reason,
  active,
  setBy,
  setAt,
  liftedBy,
  liftedAt,
  liftReason,
});
