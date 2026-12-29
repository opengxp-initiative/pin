import * as client from 'openid-client';
import { createRemoteJWKSet, decodeJwt, decodeProtectedHeader, jwtVerify, type JWTPayload } from 'jose';
import type { FastifyInstance } from 'fastify';
import { Context } from './context.ts';
import { configurationFor } from './oidc-client.ts';
import { publicUrl } from './oidc-flow.ts';
import type { OidcSettings, Provider } from './oidc-providers.ts';
import type { Config } from './config.ts';
import { revokeIdpSessions } from './identity-revoke.ts';
import { digest, requireValue, type Actor, type RecordData, type Scope } from './store.ts';

const logoutEvent = 'http://schemas.openid.net/event/backchannel-logout';
// Logout tokens are short-lived notifications; an older `iat` is refused even when the signature is good.
const maxAgeSeconds = 300;
const asymmetric = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512', 'EdDSA'];
const keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

/**
 * OpenID Connect Back-Channel Logout 1.0. The provider POSTs a signed logout token to the per-provider URL
 * `/api/v1/auth/oidc/backchannel-logout/<workspace>/<provider>`; Pin revokes the matching sessions.
 */
export function backchannelLogoutRoutes(c: Context) {
  // Its own scope: a form-encoded body parser and the spec's error shape apply to this route only.
  void c.app.register(async scope => logoutScope(c, scope));
}

async function logoutScope(c: Context, app: FastifyInstance) {
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) =>
    done(null, Object.fromEntries(new URLSearchParams(body as string))),
  );
  // The spec's error shape; the reason is for the provider's logs, never a Pin internal.
  app.setErrorHandler((error: any, _req, reply) => {
    const status = error.statusCode && error.statusCode < 500 ? 400 : 500;
    void reply
      .status(status)
      .send({ error: 'invalid_request', error_description: status === 400 ? error.message : 'Logout failed' });
  });
  app.post('/api/v1/auth/oidc/backchannel-logout/:workspace/:provider', async req => {
    const params = req.params as RecordData;
    const token = (req.body as RecordData | undefined)?.logout_token;
    requireValue(typeof token === 'string' && token.length < 8192, 'logout_token is required');
    const scope = await c.store.scopeFor(String(params.workspace));
    requireValue(scope, 'Unknown provider');
    const provider = (await c.store.get('idp', String(params.provider), scope)) as Provider | undefined;
    requireValue(provider && !provider.deleted, 'Unknown provider');
    const claims = await verifyLogoutToken(scope, provider, token, c.config);
    await claimJti(c, scope, claims);
    const login = {
      provider: provider.id,
      issuer: claims.iss!,
      sub: claims.sub,
      sid: claims.sid as string | undefined,
    };
    const revoked = await revokeIdpSessions(c, scope, login, 'idp-logout');
    await c.store.event({ id: `idp:${provider.id}`, workspace: scope.workspace }, 'auth.backchannel-logout', {
      providerId: provider.id,
      issuer: login.issuer,
      sub: login.sub ?? null,
      sid: login.sid ?? null,
      revoked,
    });
    return {};
  });
}

/**
 * Validates a logout token (spec §2.6): signature through the provider's JWKS with an asymmetric algorithm,
 * `iss`, `aud`, a recent `iat`, `jti`, the back-channel `events` member, `sid` or `sub`, and no `nonce`.
 */
export async function verifyLogoutToken(scope: Scope, provider: Provider, token: string, server: Config) {
  let unverified: JWTPayload;
  try {
    unverified = decodeJwt(token);
    const typ = decodeProtectedHeader(token).typ;
    requireValue(!typ || ['logout+jwt', 'jwt'].includes(typ.toLowerCase()), 'Unexpected token type');
  } catch (error: any) {
    if (error.statusCode) throw error;
    requireValue(false, 'Malformed logout token');
  }
  const issuer = String(unverified.iss ?? '');
  requireValue(issuersOf(provider, server.oidc).includes(issuer), 'Issuer is not this provider');
  const config = await configurationFor(scope.workspace, provider, issuer, server);
  const jwksUri = config.serverMetadata().jwks_uri;
  requireValue(jwksUri, 'Provider publishes no signing keys', 400);
  let claims: JWTPayload;
  try {
    ({ payload: claims } = await jwtVerify(token, keySet(jwksUri), {
      issuer,
      audience: provider.clientId,
      algorithms: asymmetric,
      maxTokenAge: maxAgeSeconds,
      clockTolerance: 30,
      requiredClaims: ['iat', 'jti', 'events'],
    }));
  } catch {
    requireValue(false, 'Logout token failed validation');
  }
  const events = claims.events as RecordData | undefined;
  requireValue(events && typeof events[logoutEvent] === 'object', 'Not a back-channel logout token');
  requireValue(claims.nonce === undefined, 'A logout token must not carry a nonce');
  requireValue(typeof claims.sid === 'string' || typeof claims.sub === 'string', 'A logout token needs sid or sub');
  return claims;
}

/** One use per (issuer, jti): a replayed token is refused. Kept as a record, which deny-by-default never deletes. */
async function claimJti(c: Context, scope: Scope, claims: JWTPayload) {
  const key = digest(`${claims.iss}\n${claims.jti}`);
  const inserted = await c.store.pool.query(
    `INSERT INTO records(id,kind,workspace,tenant,data) VALUES($1,'logout-jti',$2,$3,$4)
     ON CONFLICT(workspace,id) DO NOTHING RETURNING id`,
    [key, scope.workspace, scope.tenant, { id: key, at: new Date().toISOString() }],
  );
  requireValue(inserted.rowCount, 'Logout token was already used');
}

/** RP-initiated logout: where to send the browser so the provider also ends its session, if it supports that. */
export async function providerLogoutUrl(c: Context, actor: Actor) {
  if (actor.sessionMethod !== 'oidc' || !actor.sessionProvider) return undefined;
  try {
    const credential = await c.store.get('credential', actor.credentialId, actor);
    // After a workspace switch the provider is the one of the workspace where the person signed in.
    const origin = credential?.signedInWorkspace ? await c.store.scopeFor(credential.signedInWorkspace) : actor;
    if (!credential || !origin || origin.tenant !== actor.tenant) return undefined;
    const provider = (await c.store.get('idp', actor.sessionProvider, origin)) as Provider | undefined;
    if (!provider || provider.deleted) return undefined;
    const config = await configurationFor(origin.workspace, provider, credential.issuer ?? provider.issuer, c.config);
    if (!config.serverMetadata().end_session_endpoint) return undefined;
    // Pin keeps no ID token, so `id_token_hint` is absent; the provider may ask the person to confirm.
    return client.buildEndSessionUrl(config, {
      client_id: provider.clientId,
      post_logout_redirect_uri: `${publicUrl(c.config)}/`,
    }).href;
  } catch {
    return undefined;
  }
}

/** The issuers a provider's tokens may carry: one, or one per allowed tenant for multi-tenant Entra. */
export function issuersOf(provider: Provider, oidc: OidcSettings) {
  if (provider.preset === 'entra' && provider.allowedTenants.length)
    return provider.allowedTenants.map(t => `${oidc.entraAuthority}/${t}/v2.0`);
  return [provider.issuer];
}

function keySet(uri: string) {
  let set = keySets.get(uri);
  if (!set) keySets.set(uri, (set = createRemoteJWKSet(new URL(uri))));
  return set;
}
