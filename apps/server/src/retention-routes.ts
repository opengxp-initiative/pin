import { requireAdministrator } from './admin-areas.ts';
import { z } from 'zod';
import { Context } from './context.ts';
import { dutyRoles, requireHumanWith } from './duties.ts';
import {
  chatOptions,
  effectiveChatDays,
  policyBody,
  preferenceBody,
  readRetentionPolicy,
  saveRetentionPolicy,
  setUserPreference,
  userPreferenceId,
} from './retention-policy.ts';
import { legalHoldRoutes } from './legal-holds.ts';
import { requireValue, type Actor } from './store.ts';
import { proofFields, proofOf } from './fresh-auth.ts';
import { purposes } from '@pin/core';

const rolesBody = z
  .object({
    roles: z.array(z.enum(dutyRoles)).max(dutyRoles.length),
    reason: z.string().min(3).max(2000),
    ...proofFields,
  })
  .strict();

export function retentionRoutes(c: Context) {
  const { app, auth, store } = c;
  legalHoldRoutes(c);

  app.get('/api/v1/retention/policy', async req => {
    const actor = await auth.actor(req);
    requireHumanWith(actor, ['admin', 'privacy', 'legal'], 'Administrator, privacy or legal role required');
    return readRetentionPolicy(store, actor);
  });
  app.put('/api/v1/retention/policy', async req => {
    const actor = await auth.actor(req);
    requireHumanWith(actor, ['admin', 'privacy'], 'Administrator or privacy role required');
    const body = policyBody.parse(c.body(req));
    await auth.requireFreshAuth(actor, proofOf(body), purposes.retentionPolicy());
    return store.exclusive(tx => saveRetentionPolicy(store, actor, body, tx));
  });

  app.get('/api/v1/me/retention', async req => myRetention(c, await auth.actor(req, 'runs:read')));
  app.put('/api/v1/me/retention', async req => {
    const actor = await auth.actor(req, 'runs:write');
    requireValue(actor.credentialKind === 'session', 'Human session required', 403);
    const body = preferenceBody.parse(c.body(req));
    await store.transaction(tx => setUserPreference(store, actor, body.chatDays, tx));
    return myRetention(c, actor);
  });

  app.get('/api/v1/users', async req => {
    const actor = await auth.actor(req);
    requireAdministrator(actor, 'people');
    return (await store.list('user', actor))
      .filter(user => user.kind !== 'api')
      .map(user => ({ ...auth.publicActor(user), active: user.active }));
  });
  app.put('/api/v1/users/:id/roles', async req => {
    const actor = await auth.actor(req);
    requireAdministrator(actor, 'people');
    // An area holder may not hand themselves a duty; a full administrator cannot hold one anyway.
    requireValue(actor.role === 'admin' || c.params(req).id !== actor.id, 'You cannot change your own roles', 409);
    const body = rolesBody.parse(c.body(req));
    await auth.requireFreshAuth(actor, proofOf(body), purposes.rolesAssign(c.params(req).id));
    return store.transaction(tx => assignRoles(c, actor, c.params(req).id, body, tx));
  });
}

export async function assignRoles(c: Context, actor: Actor, userId: string, body: z.infer<typeof rolesBody>, tx: any) {
  const user = await c.store.get('user', userId, actor, tx);
  requireValue(user && user.workspace === actor.workspace && user.kind !== 'api', 'User not found', 404);
  // Separation of duties: an administrator account does not also hold the privacy or legal role.
  requireValue(
    user.role !== 'admin' || body.roles.length === 0,
    'Administrators cannot hold privacy or legal roles',
    409,
  );
  const roles = [...new Set(body.roles)].sort();
  await c.store.put('user', { ...user, roles }, actor, tx);
  await c.store.event(
    actor,
    'user.roles-changed',
    { userId, previous: user.roles ?? [], roles, reason: body.reason },
    undefined,
    tx,
  );
  return { ...c.auth.publicActor({ ...user, roles }), active: user.active };
}

/** What the signed-in user may choose for their own ordinary chats, and what stays outside their control. */
async function myRetention(c: Context, actor: Actor) {
  const policy = await readRetentionPolicy(c.store, actor);
  const preference = await c.store.get('retention-preference', userPreferenceId(actor.id), actor);
  return {
    chat: {
      defaultDays: policy.chat.defaultDays,
      maxDays: policy.chat.maxDays,
      chosenDays: preference?.chatDays ?? null,
      effectiveDays: effectiveChatDays(policy, preference),
      options: chatOptions(policy),
    },
    controlled: {
      userControl: false,
      rule: 'Controlled records follow the quality retention schedule of their use case.',
    },
    policyVersion: policy.version,
  };
}
