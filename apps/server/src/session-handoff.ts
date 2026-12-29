import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Context } from './context.ts';
import { personActive } from './memberships.ts';
import type { FastifyRequest } from 'fastify';
import { deliverSession, requireCsrf, sessionModeHeader } from './session-cookie.ts';
import { digest, requireValue, scopeOf, type RecordData, type Scope } from './store.ts';

const lifetimeMs = 60_000;
const refused = 'This sign-in link expired or was already used. Sign in again.';

/**
 * Handoff from the Mac app to the browser. The app, signed in with its bearer session, asks for a single-use code
 * valid for a minute and opens the Administration console with it; the console redeems it at once for a new browser
 * session of the same person. The app's token never leaves the app. The code is stored only as its digest, cannot
 * be issued from a browser page (bearer only) and works only while the session that issued it is still valid.
 */
export function sessionHandoffRoutes(c: Context) {
  c.app.post('/api/v1/auth/handoff', async req => {
    const actor = await c.auth.actor(req);
    requireValue(
      actor.credentialKind === 'session' && actor.sessionTransport === 'bearer',
      'Only the Pin app can open the console this way',
      403,
    );
    const code = randomBytes(32).toString('base64url');
    const expiresAt = Date.now() + lifetimeMs;
    const record = {
      id: digest(code),
      actorId: actor.id,
      credentialId: (actor as RecordData).credentialId,
      status: 'pending',
      expiresAt,
    };
    await c.store.put('session-handoff', record, scopeOf(actor));
    await c.store.event(actor, 'auth.handoff-issued', { purpose: 'admin-console' });
    return { code, expiresAt: new Date(expiresAt).toISOString() };
  });

  /**
   * Which account a code signs in to, so the browser can ask the person before redeeming it. Nothing is spent or
   * recorded; the code must be one redeem would still accept, and the same browser-only and CSRF rules apply.
   */
  c.app.post('/api/v1/auth/handoff/inspect', async req => {
    const found = await presented(c, req);
    const { user, handoff } = await usable(c, found.scope, found.data.id);
    const workspace = await c.store.get('workspace', found.scope.workspace, found.scope);
    return {
      person: { name: user.name, username: user.id },
      workspace: { id: found.scope.workspace, name: workspace?.name ?? found.scope.workspace },
      expiresAt: new Date(handoff.expiresAt).toISOString(),
    };
  });

  c.app.post('/api/v1/auth/handoff/redeem', async (req, reply) => {
    const found = await presented(c, req);
    const { user, source } = await c.store.exclusive(tx => spend(c, found!.scope, found!.data.id, tx));
    // Outside the transaction: starting a session appends to the Trail, which takes its own lock.
    return deliverSession(req, reply, await c.auth.startSession(user, found!.scope, undefined, source));
  });
}

type Tx = Parameters<Context['store']['put']>[3];

/** The code from a browser request, found by its digest (an indexed lookup, never a comparison of codes). */
async function presented(c: Context, req: FastifyRequest) {
  const { code } = z
    .object({ code: z.string().min(20).max(200) })
    .strict()
    .parse(c.body(req));
  requireValue(req.headers[sessionModeHeader] === 'cookie', 'Open this link in a browser', 400);
  requireCsrf(req);
  const found = await c.store.locate('session-handoff', digest(code));
  requireValue(found, refused, 401);
  return found;
}

/** Checks the code and marks it used in one transaction; returns who it signs in and the session it continues. */
async function spend(c: Context, scope: Scope, id: string, tx: Tx) {
  const checked = await usable(c, scope, id, tx);
  // Used in the same transaction: a second redeem of the same code finds it spent.
  await c.store.put('session-handoff', { ...checked.handoff, status: 'used' }, scope, tx);
  return checked;
}

/** A pending, unexpired code whose issuing session and person are still valid; every refusal looks the same. */
async function usable(c: Context, scope: Scope, id: string, tx?: Tx) {
  const handoff = await c.store.get('session-handoff', id, scope, tx);
  requireValue(handoff?.status === 'pending' && handoff.expiresAt > Date.now(), refused, 401);
  const source = await c.store.get('credential', handoff.credentialId, scope, tx);
  requireValue(live(source), refused, 401);
  const user = await c.store.get('user', handoff.actorId, scope, tx);
  requireValue(user?.active && (await personActive(c.store, scope, user)), refused, 401);
  return { user: user as RecordData, source: source as RecordData, handoff };
}

const live = (credential?: RecordData) =>
  Boolean(credential && credential.kind === 'session' && !credential.revoked && credential.expiresAt > Date.now());
