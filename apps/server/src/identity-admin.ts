import { requireAdministrator } from './admin-areas.ts';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { purposes } from '@pin/core';
import { Context } from './context.ts';
import { digest, requireValue, type Actor, type RecordData } from './store.ts';
import { proofFields, proofOf } from './fresh-auth.ts';
import { readIdentitySettings, sessionBounds, type IdentitySettings } from './identity-settings.ts';
import { buildProvider, providerBody, type Provider } from './oidc-providers.ts';
import { isLinkedMembership } from './memberships.ts';
import { emailKey, normalizeEmail } from './email-address.ts';

const reason = z.string().min(3).max(2000);
const settingsBody = z
  .object({
    version: z.number().int().min(0),
    allowPassword: z.boolean(),
    breakGlassAdminId: z.string().min(1).max(100).nullable(),
    stepUpRequireMfa: z.boolean(),
    // Optional so older clients keep working: absent means unchanged.
    sessionIdleMinutes: z.number().int().min(sessionBounds.idleMinutes[0]).max(sessionBounds.idleMinutes[1]).optional(),
    sessionAbsoluteHours: z
      .number()
      .int()
      .min(sessionBounds.absoluteHours[0])
      .max(sessionBounds.absoluteHours[1])
      .optional(),
    reason,
    ...proofFields,
  })
  .strict();
const inviteBody = z
  .object({
    userId: z.string().min(1).max(100),
    ttlHours: z.number().int().min(1).max(336).default(72),
    reason,
    ...proofFields,
  })
  .strict();
const emailBody = z.object({ email: z.string().email().max(200), reason, ...proofFields }).strict();
const removeBody = z.object({ version: z.number().int().positive().optional(), reason, ...proofFields }).strict();
const homeOnly = "Sign-in identities belong to the person's account in their home workspace";

/** Administrator routes for sign-in providers, sign-in policy, invitations and user email addresses. */
export function identityAdminRoutes(c: Context) {
  const { app, store, auth } = c;
  const admin = async (req: any) => {
    const actor = await auth.actor(req);
    requireAdministrator(actor, 'security');
    return actor;
  };

  // A provider can grant the admin role at the next login. Trust changes require full administration.
  const trustAdmin = async (req: unknown) => {
    const actor = await admin(req);
    requireAdministrator(actor);
    return actor;
  };

  app.get('/api/v1/identity/providers', async req => store.list('idp', await admin(req)));

  app.post('/api/v1/identity/providers', async req => {
    const actor = await trustAdmin(req);
    const body = providerBody.parse(c.body(req));
    await auth.requireFreshAuth(actor, proofOf(body), purposes.identityProvider(body.id));
    return store.exclusive(async tx => {
      requireValue(!(await store.get('idp', body.id, actor, tx)), 'Provider id is already used', 409);
      return save(c, actor, buildProvider(body, actor.id, 1, c.config.oidc), 'created', body.reason, tx);
    });
  });

  app.put('/api/v1/identity/providers/:id', async req => {
    const actor = await trustAdmin(req);
    const id = c.params(req).id;
    const body = providerBody.parse(c.body(req));
    requireValue(body.id === id, 'Provider id cannot change');
    await auth.requireFreshAuth(actor, proofOf(body), purposes.identityProvider(id));
    return store.exclusive(async tx => {
      const previous = (await store.get('idp', id, actor, tx)) as Provider | undefined;
      requireValue(previous && !previous.deleted, 'Provider not found', 404);
      requireValue(
        body.version === undefined || body.version === previous.version,
        'Provider changed. Reload before editing.',
        409,
      );
      const next = buildProvider(body, actor.id, previous.version + 1, c.config.oidc);
      if (!next.enabled) await requireOtherSignIn(c, actor, id, tx);
      return save(c, actor, next, 'updated', body.reason, tx);
    });
  });

  app.delete('/api/v1/identity/providers/:id', async req => {
    const actor = await trustAdmin(req);
    const id = c.params(req).id;
    const body = removeBody.parse(c.body(req));
    await auth.requireFreshAuth(actor, proofOf(body), purposes.identityProvider(id));
    return store.exclusive(async tx => {
      const previous = (await store.get('idp', id, actor, tx)) as Provider | undefined;
      requireValue(previous && !previous.deleted, 'Provider not found', 404);
      requireValue(
        body.version === undefined || body.version === previous.version,
        'Provider changed. Reload before editing.',
        409,
      );
      await requireOtherSignIn(c, actor, id, tx);
      const removed = { ...previous, enabled: false, deleted: true, version: previous.version + 1 };
      return save(c, actor, removed, 'deleted', body.reason, tx);
    });
  });

  app.get('/api/v1/identity/settings', async req => readIdentitySettings(store, await admin(req)));

  app.put('/api/v1/identity/settings', async req => {
    const actor = await admin(req);
    const body = settingsBody.parse(c.body(req));
    await auth.requireFreshAuth(actor, proofOf(body), purposes.identitySettings());
    return store.exclusive(async tx => {
      const previous = await readIdentitySettings(store, actor, tx);
      requireValue(body.version === previous.version, 'Settings changed; reload before editing', 409);
      await checkSettings(c, actor, body, tx);
      const next: IdentitySettings = {
        id: 'identity',
        version: previous.version + 1,
        allowPassword: body.allowPassword,
        breakGlassAdminId: body.breakGlassAdminId,
        stepUpRequireMfa: body.stepUpRequireMfa,
        sessionIdleMinutes: body.sessionIdleMinutes ?? previous.sessionIdleMinutes,
        sessionAbsoluteHours: body.sessionAbsoluteHours ?? previous.sessionAbsoluteHours,
      };
      requireValue(
        next.sessionIdleMinutes <= next.sessionAbsoluteHours * 60,
        'The idle timeout cannot exceed the session lifetime',
      );
      await store.put('identity-settings', next, actor, tx);
      await store.event(
        actor,
        'identity.settings-changed',
        { previous, settings: next, reason: body.reason },
        undefined,
        tx,
      );
      return next;
    });
  });

  app.post('/api/v1/identity/invites', async req => {
    const actor = await admin(req);
    const body = inviteBody.parse(c.body(req));
    await auth.requireFreshAuth(actor, proofOf(body), purposes.identityInvite(body.userId));
    const user = await store.get('user', body.userId, actor);
    requireValue(user && user.kind !== 'api' && user.active, 'User not found', 404);
    if (user.role === 'admin' || user.adminAreas?.length) requireAdministrator(actor);
    requireValue(!isLinkedMembership(user), homeOnly, 409);
    const token = randomBytes(32).toString('base64url');
    const expiresAt = Date.now() + body.ttlHours * 3600_000;
    await store.put(
      'identity-invite',
      { id: digest(token), userId: user.id, status: 'pending', expiresAt, createdBy: actor.id },
      actor,
    );
    await store.event(actor, 'identity.invited', {
      userId: user.id,
      expiresAt: new Date(expiresAt).toISOString(),
      reason: body.reason,
    });
    return { token, expiresAt: new Date(expiresAt).toISOString() };
  });

  app.put('/api/v1/identity/users/:id/email', async req => {
    const actor = await admin(req);
    const userId = c.params(req).id;
    const body = emailBody.parse(c.body(req));
    await auth.requireFreshAuth(actor, proofOf(body), purposes.identityEmail(userId));
    return store.exclusive(async tx => {
      const user = await store.get('user', userId, actor, tx);
      requireValue(user && user.kind !== 'api', 'User not found', 404);
      if (user.role === 'admin' || user.adminAreas?.length) requireAdministrator(actor);
      requireValue(!isLinkedMembership(user), homeOnly, 409);
      const email = normalizeEmail(body.email);
      const others = (await store.list('user', actor, tx)).filter(u => u.id !== userId && emailKey(u.email) === email);
      requireValue(!others.length, 'Another account already uses this email', 409);
      await store.put('user', { ...user, email }, actor, tx);
      await store.event(
        actor,
        'identity.email-set',
        { userId, previous: user.email ?? null, email, reason: body.reason },
        undefined,
        tx,
      );
      return { id: userId, email };
    });
  });
}

async function save(c: Context, actor: Actor, provider: Provider, change: string, why: string, tx: any) {
  await c.store.put('idp', provider, actor, tx);
  await c.store.event(actor, 'identity.provider-saved', { change, provider, reason: why }, undefined, tx);
  return provider;
}

/** Password sign-in is off, so the last way in must not be switched off. */
async function requireOtherSignIn(c: Context, actor: Actor, providerId: string, tx: any) {
  const settings = await readIdentitySettings(c.store, actor, tx);
  if (settings.allowPassword) return;
  const others = ((await c.store.list('idp', actor, tx)) as Provider[]).filter(
    p => p.id !== providerId && p.enabled && !p.deleted,
  );
  requireValue(others.length > 0, 'Password sign-in is off; keep at least one enabled provider', 409);
}

async function checkSettings(c: Context, actor: Actor, body: z.infer<typeof settingsBody>, tx: any) {
  if (body.breakGlassAdminId) {
    const user = await c.store.get('user', body.breakGlassAdminId, actor, tx);
    requireValue(
      user && user.kind !== 'api' && user.active && user.role === 'admin' && user.password,
      'The break-glass account must be an active administrator with a local password',
      409,
    );
  }
  if (body.allowPassword) return;
  requireValue(body.breakGlassAdminId, 'Name a break-glass administrator before turning password sign-in off', 409);
  const providers = ((await c.store.list('idp', actor, tx)) as Provider[]).filter(
    (p: RecordData) => p.enabled && !p.deleted,
  );
  requireValue(providers.length > 0, 'Enable at least one sign-in provider before turning password sign-in off', 409);
}
