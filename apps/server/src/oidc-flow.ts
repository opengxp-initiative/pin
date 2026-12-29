import type { Config } from './config.ts';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { Context } from './context.ts';
import { digest, requireValue, type RecordData, type Scope } from './store.ts';
import { authorizationUrl, challengeOf, configurationFor, exchange, newSecrets } from './oidc-client.ts';
import { issuerFor, type Provider } from './oidc-providers.ts';
import { requireProviderClaims, resolveAccount } from './oidc-accounts.ts';
import { claimOnce } from './oidc-once.ts';
import { freshAuthWindowMs } from './fresh-auth.ts';
import { personOf } from './memberships.ts';

const flowTtlMs = 10 * 60_000;
const codeTtlMs = 2 * 60_000;
const challenge = z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'Invalid PKCE challenge');
export const verifier = z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/, 'Invalid PKCE verifier');
const clientKind = z.enum(['web', 'desktop']);

export const loginQuery = z
  .object({
    provider: z.string().max(60),
    workspace: z.string().max(60).optional(),
    client: clientKind,
    challenge,
    tenant: z.string().max(60).optional(),
    invite: z.string().max(200).optional(),
    popup: z.enum(['1']).optional(),
  })
  .strict();

export const stepUpBody = z
  .object({
    purpose: z.string().min(3).max(300),
    client: clientKind,
    challenge,
    provider: z.string().max(60).optional(),
    popup: z.boolean().optional(),
  })
  .strict();

export const redeemBody = z.object({ code: z.string().min(20).max(200), verifier }).strict();

export const publicUrl = (config: Pick<Config, 'publicUrl'>) => {
  const url = config.publicUrl;
  requireValue(url, 'Single sign-on needs PIN_PUBLIC_URL to be configured', 503);
  return url.replace(/\/$/, '');
};
const redirectUri = (config: Pick<Config, 'publicUrl'>) => `${publicUrl(config)}/api/v1/auth/oidc/callback`;

export async function enabledProvider(c: Context, scope: Scope, providerId: string) {
  const provider = (await c.store.get('idp', providerId, scope)) as Provider | undefined;
  requireValue(provider && provider.enabled && !provider.deleted, 'Sign-in provider is not available', 404);
  return provider;
}

type FlowInput = {
  scope: Scope;
  provider: Provider;
  tenant?: string;
  client: 'web' | 'desktop';
  challenge: string;
  popup?: boolean;
  purpose: 'login' | 'step-up';
  actor?: RecordData;
  stepUpPurpose?: string;
  inviteDigest?: string;
  loginHint?: string;
};

/** Records one pending sign-in and returns the provider URL the browser must visit. */
export async function beginFlow(c: Context, i: FlowInput) {
  const issuer = issuerFor(i.provider, i.tenant, c.config.oidc);
  const config = await configurationFor(i.scope.workspace, i.provider, issuer, c.config);
  const secrets = newSecrets();
  await c.store.put(
    'oidc-flow',
    {
      id: digest(secrets.state),
      workspace: i.scope.workspace,
      providerId: i.provider.id,
      issuer,
      purpose: i.purpose,
      client: i.client,
      popup: i.popup ?? false,
      challenge: i.challenge,
      nonce: secrets.nonce,
      verifier: secrets.verifier,
      actorId: i.actor?.id,
      stepUpPurpose: i.stepUpPurpose,
      inviteDigest: i.inviteDigest,
      status: 'pending',
      expiresAt: Date.now() + flowTtlMs,
    },
    i.scope,
  );
  const url = await authorizationUrl(config, {
    ...secrets,
    redirectUri: redirectUri(c.config),
    scopes: ['openid', 'profile', 'email'],
    reauthenticate: i.purpose === 'step-up',
    loginHint: i.loginHint,
    hd: i.provider.hd || undefined,
  });
  return url.href;
}

/** Handles the provider's redirect. Returns where to send the browser: back to the web app or the desktop app. */
export async function completeCallback(c: Context, rawUrl: string) {
  const url = new URL(rawUrl, publicUrl(c.config));
  const state = url.searchParams.get('state') ?? '';
  const claimed = state ? await claimOnce(c.store, 'oidc-flow', digest(state)) : undefined;
  requireValue(claimed, 'This sign-in link is invalid or was already used', 400);
  const flow = claimed.data;
  try {
    requireValue(flow.expiresAt > Date.now(), 'Sign-in took too long; start again', 400);
    const code = await finish(
      c,
      claimed.scope,
      flow,
      new URL(`${publicUrl(c.config)}${url.pathname}${url.search}`),
      state,
    );
    return landing(c.config, flow, { code, flow: flow.purpose });
  } catch (error: any) {
    const reason = error.statusCode && error.statusCode < 500 ? error.message : 'Sign-in failed';
    await c.store.event({ id: 'anonymous', workspace: flow.workspace }, 'auth.sso-refused', {
      providerId: flow.providerId,
      purpose: flow.purpose,
      reason,
    });
    return landing(c.config, flow, { error: reason });
  }
}

async function finish(c: Context, scope: Scope, flow: RecordData, callbackUrl: URL, state: string) {
  const provider = await enabledProvider(c, scope, flow.providerId);
  const config = await configurationFor(scope.workspace, provider, flow.issuer, c.config);
  const claims = await exchange(config, callbackUrl, { state, nonce: flow.nonce, verifier: flow.verifier });
  requireProviderClaims(provider, claims, flow.issuer);
  const authTime = typeof claims.auth_time === 'number' ? new Date(claims.auth_time * 1000).toISOString() : undefined;
  const amr = Array.isArray(claims.amr) ? claims.amr.filter((v): v is string => typeof v === 'string') : [];
  // `sid` lets a back-channel logout from the provider end exactly this sign-in.
  const sid = typeof claims.sid === 'string' ? claims.sid : undefined;
  const record = {
    challenge: flow.challenge,
    providerId: provider.id,
    issuer: claims.iss,
    sub: claims.sub,
    sid,
    authTime,
    amr,
  };
  if (flow.purpose === 'login') {
    const user = await resolveAccount(c.store, c.auth, scope, provider, claims, flow.inviteDigest);
    return issueCode(c, scope, { ...record, kind: 'login', userId: user.id });
  }
  const user = await c.store.get('user', flow.actorId, scope);
  const person = user?.active ? await personOf(c.store, scope, user) : undefined;
  const linked = (person?.identities ?? []).some(
    (i: RecordData) => i.providerId === provider.id && i.issuer === claims.iss && i.sub === claims.sub,
  );
  requireValue(user?.active && person?.active && linked, 'Confirm with the same account you signed in with', 403);
  requireValue(
    authTime && Date.now() - Date.parse(authTime) <= freshAuthWindowMs && Date.parse(authTime) <= Date.now() + 30_000,
    'The provider did not confirm a fresh sign-in',
    401,
  );
  return issueCode(c, scope, {
    ...record,
    kind: 'step-up',
    userId: user.id,
    purpose: flow.stepUpPurpose,
    nonce: flow.nonce,
  });
}

async function issueCode(c: Context, scope: Scope, data: RecordData) {
  const code = randomBytes(32).toString('base64url');
  await c.store.put(
    'oidc-code',
    { ...data, id: digest(code), status: 'pending', expiresAt: Date.now() + codeTtlMs },
    scope,
  );
  return code;
}

function landing(config: Pick<Config, 'publicUrl'>, flow: RecordData, params: Record<string, string>) {
  const query = new URLSearchParams(params);
  if (flow.client === 'desktop') return `pin://auth/callback?${query}`;
  const web = new URLSearchParams(Object.entries(params).map(([k, v]) => [`pin_${k}`, v]));
  if (flow.popup) web.set('pin_popup', '1');
  return `${publicUrl(config)}/?${web}`;
}

/** Trades a one-time code plus the client's PKCE verifier for a Pin session or a step-up ticket. */
export async function redeemCode(c: Context, body: z.infer<typeof redeemBody>) {
  const claimed = await claimOnce(c.store, 'oidc-code', digest(body.code));
  requireValue(claimed && claimed.data.expiresAt > Date.now(), 'Code is invalid, expired or already used', 401);
  const data = claimed.data;
  // The code is already spent: a wrong verifier burns it, so an intercepting app gets one guess at most.
  const expected = Buffer.from(data.challenge);
  const actual = Buffer.from(await challengeOf(body.verifier));
  requireValue(expected.length === actual.length && timingSafeEqual(expected, actual), 'Verifier does not match', 401);
  const user = await c.store.get('user', data.userId, claimed.scope);
  requireValue(user?.active, 'This account is deactivated', 403);
  if (data.kind === 'login')
    return c.auth.startSession(user, claimed.scope, {
      provider: data.providerId,
      issuer: data.issuer,
      sub: data.sub,
      sid: data.sid,
      authTime: data.authTime,
      amr: data.amr,
    });
  const ticket = randomBytes(32).toString('base64url');
  const expiresAt = Math.min(Date.now() + codeTtlMs, Date.parse(data.authTime) + freshAuthWindowMs);
  requireValue(expiresAt > Date.now(), 'Confirmation expired; try again', 401);
  await c.store.put(
    'fresh-ticket',
    {
      id: digest(ticket),
      actorId: user.id,
      purpose: data.purpose,
      nonce: data.nonce,
      providerId: data.providerId,
      sub: data.sub,
      authTime: data.authTime,
      amr: data.amr,
      status: 'pending',
      expiresAt,
    },
    claimed.scope,
  );
  return { ticket, expiresAt: new Date(expiresAt).toISOString() };
}
