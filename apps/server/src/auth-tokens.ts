import { randomBytes } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Context } from './context.ts';
import { personActive } from './memberships.ts';
import { digest, id, requireValue, type Db, type RecordData, type Scope, type Store } from './store.ts';

/** Scopes only a human session can hold: never grantable to API keys or delegations. */
export const humanOnlyScopes = ['admin:keys', 'policy:write', 'devices:pair', 'gates:decide', 'agents:propose'];
const exchange = 'urn:ietf:params:oauth:grant-type:token-exchange';
const accessToken = 'urn:ietf:params:oauth:token-type:access_token';
const scope = z
  .string()
  .max(512)
  .regex(/^[a-z:]+(?: [a-z:]+)*$/);
const grant = z.discriminatedUnion('grant_type', [
  z.strictObject({ grant_type: z.literal('client_credentials'), scope }),
  z.strictObject({
    grant_type: z.literal(exchange),
    scope,
    subject_token: z.string().min(1).max(512),
    subject_token_type: z.literal(accessToken),
  }),
]);
const revoke = z.strictObject({
  token: z.string().min(1).max(512),
  token_type_hint: z.literal('access_token').optional(),
});

// Keep the existing API key as client authentication. Only an original key can mint or revoke a token.
export function appTokenRoutes({ app, store }: Context) {
  app.register(async app => {
    app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => {
      const fields = new URLSearchParams(String(body));
      const data = Object.fromEntries(fields);
      done(null, Object.keys(data).length === fields.size ? data : null);
    });
    app.addHook('onRequest', async (_req, reply) => {
      reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache');
    });
    app.post('/api/v1/auth/token', { bodyLimit: 4096 }, async req => {
      const parsed = grant.safeParse(req.body);
      requireValue(parsed.success, 'invalid_request');
      return store.exclusive(async tx => {
        const client = await clientOf(store, req, tx);
        return issue(store, client, parsed.data, tx);
      });
    });
    app.post('/api/v1/auth/revoke', { bodyLimit: 4096 }, async req => {
      const parsed = revoke.safeParse(req.body);
      requireValue(parsed.success, 'invalid_request');
      return store.exclusive(async tx => {
        const { key, home, user } = await clientOf(store, req, tx);
        const child = await store.get('credential', digest(parsed.data.token), home, tx);
        // Unknown, already revoked and unrelated tokens all receive the same response.
        if (child && child.issuerKeyId === key.id && !child.revoked) {
          await store.put('credential', { ...child, revoked: true }, home, tx);
          await store.event(
            { ...home, id: user.id, clientId: user.id, credentialKind: 'api' },
            'app-token.revoked',
            { issuanceId: child.issuanceId, actorId: child.actorId },
            undefined,
            tx,
          );
        }
        return { ok: true };
      });
    });
  });
}

async function clientOf(store: Store, req: FastifyRequest, tx: Db) {
  const header = req.headers.authorization ?? '';
  const basic = /^Basic ([\w+/]+=*)$/i.exec(header);
  const credentials = basic ? Buffer.from(basic[1], 'base64').toString('utf8').split(':') : [];
  const secret = basic ? credentials[1] : /^Bearer ([\w-]+)$/i.exec(header)?.[1];
  requireValue(secret && (!basic || credentials.length === 2), 'invalid_client', 401);
  const found = await store.locate('credential', digest(secret), tx);
  const key = found?.data;
  requireValue(
    found && key?.kind === 'api' && !key.issuerKeyId && !key.revoked && key.expiresAt > Date.now(),
    'invalid_client',
    401,
  );
  const home = found.scope;
  const user = await store.get('user', key.actorId, home, tx);
  requireValue(
    user?.active && user.kind === 'api' && user.workspace === home.workspace && (!basic || credentials[0] === user.id),
    'invalid_client',
    401,
  );
  return { key, home, user };
}

async function issue(
  store: Store,
  { key, home, user }: Awaited<ReturnType<typeof clientOf>>,
  request: z.infer<typeof grant>,
  tx: Db,
) {
  const scopes = [...new Set(request.scope.split(' '))];
  const limits: string[][] = [key.scopes, user.scopes];
  let actorId = user.id;
  let expiresAt = Math.min(Date.now() + 300_000, key.expiresAt);
  let subject: RecordData | undefined;
  if (request.grant_type === exchange) {
    subject = await store.get('credential', digest(request.subject_token), home, tx);
    requireValue(
      subject?.kind === 'delegated-api' && !subject.issuerKeyId && !subject.revoked && subject.clientId === user.id,
      'invalid_grant',
    );
    const delegation = await store.get('delegation', subject.delegationId, home, tx);
    requireValue(
      delegation &&
        delegation.workspace === home.workspace &&
        !delegation.revoked &&
        delegation.clientId === user.id &&
        delegation.actorId === subject.actorId,
      'invalid_grant',
    );
    const owner = await store.get('user', subject.actorId, home, tx);
    requireValue(
      owner?.active && owner.workspace === home.workspace && (await personActive(store, home, owner, tx)),
      'invalid_grant',
    );
    limits.push(owner.scopes, subject.scopes, delegation.scopes);
    actorId = owner.id;
    expiresAt = Math.min(expiresAt, subject.expiresAt, delegation.expiresAt);
  }
  requireValue(
    scopes.every(s => !humanOnlyScopes.includes(s) && limits.every(l => l.includes(s))),
    'invalid_scope',
  );
  const expiresIn = Math.floor((expiresAt - Date.now()) / 1000);
  requireValue(expiresIn > 0, 'invalid_grant');
  const token = randomBytes(32).toString('base64url');
  const issuanceId = id();
  const kind = subject ? 'delegated-api' : 'api';
  await store.put(
    'credential',
    {
      id: digest(token),
      issuanceId,
      actorId,
      clientId: user.id,
      kind,
      scopes,
      expiresAt,
      issuerKeyId: key.id,
      subjectKeyId: subject?.id,
      delegationId: subject?.delegationId,
    },
    home,
    tx,
  );
  await store.event(
    { ...home, id: actorId, clientId: user.id, credentialKind: kind },
    'app-token.issued',
    { issuanceId, actorId, clientId: user.id, delegationId: subject?.delegationId, scopes, expiresAt },
    undefined,
    tx,
  );
  return {
    access_token: token,
    token_type: 'Bearer',
    expires_in: expiresIn,
    scope: scopes.join(' '),
    ...(subject ? { issued_token_type: accessToken } : {}),
  };
}

// Check the parent credentials again for each request and immediately before dispatch.
export async function requireTokenParents(store: Store, home: Scope, token: RecordData) {
  if (!token.issuerKeyId) return;
  const client = await store.get('credential', token.issuerKeyId, home);
  requireValue(
    client?.kind === 'api' && client.actorId === token.clientId && current(client, token),
    'Client credential revoked',
    403,
  );
  if (token.kind === 'delegated-api') {
    const subject = await store.get('credential', token.subjectKeyId, home);
    requireValue(
      subject?.kind === 'delegated-api' &&
        subject.actorId === token.actorId &&
        subject.clientId === token.clientId &&
        subject.delegationId === token.delegationId &&
        current(subject, token),
      'Subject credential revoked',
      403,
    );
  }
}
function current(parent: RecordData, token: RecordData) {
  return (
    !parent.revoked &&
    !parent.issuerKeyId &&
    parent.expiresAt > Date.now() &&
    token.scopes.every((s: string) => parent.scopes.includes(s))
  );
}
