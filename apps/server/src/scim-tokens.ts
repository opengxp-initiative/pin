import { requireAdministrator } from './admin-areas.ts';
import { randomBytes } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { purposes } from '@pin/core';
import { Context } from './context.ts';
import { proofFields, proofOf } from './fresh-auth.ts';
import { digest, id, requireValue, type Actor, type RecordData } from './store.ts';

const reason = z.string().trim().min(3).max(2000);
const createBody = z
  .object({
    name: z.string().regex(/^[a-z][a-z0-9-]{1,39}$/, 'Use a short lowercase client name, such as entra or okta'),
    // The sign-in provider whose users this client provisions; its `externalId` then links them at sign-in.
    providerId: z.string().max(60).nullable().default(null),
    reason,
    ...proofFields,
  })
  .strict();
const revokeBody = z.object({ reason, ...proofFields }).strict();

/** The SCIM client as it acts in the Trail: `scim:<name>`. It is never a Pin user and holds no Pin API scope. */
export type ScimClient = Actor & { tokenId: string; clientName: string; providerId: string | null };

/**
 * Per-workspace SCIM bearer tokens. Stored as a digest under their own record kind, so a SCIM token is never a
 * Pin credential (it opens only /scim/v2) and a Pin session is never a SCIM token.
 */
export function scimTokenRoutes(c: Context) {
  const { app, store, auth } = c;
  const admin = async (req: FastifyRequest) => {
    const actor = await auth.actor(req);
    requireAdministrator(actor, 'security');
    return actor;
  };

  app.get('/api/v1/identity/scim-tokens', async req => {
    const actor = await admin(req);
    return (await store.list('scim-token', actor)).map(publicToken);
  });

  app.post('/api/v1/identity/scim-tokens', async req => {
    const actor = await admin(req);
    const body = createBody.parse(c.body(req));
    await auth.requireFreshAuth(actor, proofOf(body), purposes.scimTokenCreate(body.name));
    if (body.providerId) requireValue(await store.get('idp', body.providerId, actor), 'Provider not found', 404);
    const token = 'scim_' + randomBytes(32).toString('base64url');
    const record = {
      id: digest(token),
      tokenId: id(),
      name: body.name,
      providerId: body.providerId,
      createdBy: actor.id,
      createdAt: new Date().toISOString(),
      revoked: false,
    };
    await store.transaction(async tx => {
      await store.put('scim-token', record, actor, tx);
      await store.event(actor, 'scim.token-created', { ...publicToken(record), reason: body.reason }, undefined, tx);
    });
    // Shown once. Only its digest is kept.
    return { ...publicToken(record), token };
  });

  app.delete('/api/v1/identity/scim-tokens/:id', async req => {
    const actor = await admin(req);
    const tokenId = c.params(req).id;
    const body = revokeBody.parse(c.body(req));
    await auth.requireFreshAuth(actor, proofOf(body), purposes.scimTokenRevoke(tokenId));
    return store.exclusive(async tx => {
      const record = (await store.list('scim-token', actor, tx)).find(t => t.tokenId === tokenId);
      requireValue(record && !record.revoked, 'SCIM token not found', 404);
      const revoked = { ...record, revoked: true, revokedAt: new Date().toISOString(), revokedBy: actor.id };
      await store.put('scim-token', revoked, actor, tx);
      await store.event(actor, 'scim.token-revoked', { ...publicToken(revoked), reason: body.reason }, undefined, tx);
      return publicToken(revoked);
    });
  });
}

/** Resolves a SCIM request's bearer token to its workspace and client. Pin sessions and API keys never match. */
export async function scimClient(c: Context, req: FastifyRequest): Promise<ScimClient> {
  const token = req.headers.authorization?.replace(/^Bearer /, '');
  requireValue(token && token.length <= 200, 'Authentication required', 401);
  const found = await c.store.locate('scim-token', digest(token));
  requireValue(found && !found.data.revoked, 'Invalid or revoked SCIM token', 401);
  const scope = await c.store.scopeFor(found.scope.workspace);
  requireValue(scope && scope.tenant === found.scope.tenant, 'Invalid or revoked SCIM token', 401);
  const t = found.data;
  return {
    id: `scim:${t.name}`,
    ...scope,
    credentialKind: 'scim',
    clientId: t.tokenId,
    tokenId: t.tokenId,
    clientName: t.name,
    providerId: t.providerId ?? null,
  };
}

const publicToken = (t: RecordData) => ({
  id: t.tokenId as string,
  name: t.name as string,
  providerId: (t.providerId ?? null) as string | null,
  createdBy: t.createdBy as string,
  createdAt: t.createdAt as string,
  revoked: Boolean(t.revoked),
  revokedAt: (t.revokedAt ?? null) as string | null,
});
