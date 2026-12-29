import { z } from 'zod';
import { proofFields, proofOf } from './fresh-auth.ts';
import { activeRunStatuses, purposes } from '@pin/core';
import type { Context } from './context.ts';
import { requireValue, type Actor, type Db } from './store.ts';

export function contentKeyRoutes(c: Context) {
  c.app.delete('/api/v1/conversations/:id/content', async req => {
    const a = await c.auth.actor(req, 'runs:write');
    const conversation = await c.store.get('conversation', c.params(req).id, a);
    requireValue(conversation && conversation.actorId === a.id, 'Conversation not found', 404);
    const body = z.object(proofFields).parse(c.body(req));
    await c.auth.requireFreshAuth(a, proofOf(body), purposes.contentErase(conversation.id));
    return c.store.transaction(async client => {
      // Hold changes and new runs append to this same Trail before committing.
      await c.store.lockChain(a.workspace, client);
      await assertErasable(client, a, conversation.id);
      const erasure = await c.store.contentKeys.destroy(a, conversation.id, 'user-requested', { actor: a, client });
      requireValue(
        erasure.reason !== 'no-key',
        'This conversation predates content encryption and cannot be erased',
        409,
      );
      return { conversationId: conversation.id, ...erasure };
    });
  });
}

async function assertErasable(client: Db, a: Actor, conversationId: string) {
  const {
    rows: [state],
  } = await client.query(
    `SELECT bool_or(data->>'profile' IS DISTINCT FROM 'ordinary') AS controlled,
            bool_or(data->>'status'=ANY($4)) AS active,
            pin_under_legal_hold($1,$5,$3) AS held
     FROM records WHERE kind='run' AND workspace=$1 AND tenant=$2 AND data->>'conversationId'=$3`,
    [a.workspace, a.tenant, conversationId, activeRunStatuses, a.id],
  );
  requireValue(!state.controlled, 'Controlled runs are retained under policy and cannot be erased by their user', 403);
  requireValue(!state.active, 'A run is still active; cancel it before erasing', 409);
  requireValue(!state.held, 'A legal hold applies; content cannot be erased', 409);
}
