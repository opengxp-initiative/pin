import { Context } from './context.ts';
import { digest, requireValue, type RecordData } from './store.ts';
import { readIdentitySettings } from './identity-settings.ts';
import { publicProvider, type Provider } from './oidc-providers.ts';
import {
  beginFlow,
  completeCallback,
  enabledProvider,
  loginQuery,
  redeemBody,
  redeemCode,
  stepUpBody,
} from './oidc-flow.ts';
import { backchannelLogoutRoutes, providerLogoutUrl } from './oidc-logout.ts';
import { clearSessionCookie, deliverSession } from './session-cookie.ts';
import { personOf } from './memberships.ts';
import { PrivateChats } from './private-chat.ts';

/**
 * Single sign-in endpoints. None of them grants anything by itself: a session exists only after the
 * code from the callback is redeemed with the client's own PKCE verifier.
 */
export function oidcRoutes(c: Context) {
  const { app, store, auth } = c;

  app.get('/api/v1/auth/providers', async req => {
    const hint = (req.query as RecordData).workspace;
    const scope = await store.scopeFor(typeof hint === 'string' ? hint : c.config.defaultWorkspace);
    if (!scope) return { providers: [], passwordSignIn: true };
    const providers = ((await store.list('idp', scope)) as Provider[]).filter(p => p.enabled && !p.deleted);
    const settings = await readIdentitySettings(store, scope);
    return {
      workspace: scope.workspace,
      providers: providers.map(publicProvider),
      passwordSignIn: settings.allowPassword,
      breakGlassSignIn: Boolean(settings.breakGlassAdminId),
    };
  });

  app.get('/api/v1/auth/oidc/start', async (req, reply) => {
    const q = loginQuery.parse(req.query);
    const scope = await store.requireScope(q.workspace ?? c.config.defaultWorkspace);
    const provider = await enabledProvider(c, scope, q.provider);
    const url = await beginFlow(c, {
      scope,
      provider,
      tenant: q.tenant,
      client: q.client,
      challenge: q.challenge,
      popup: q.popup === '1',
      purpose: 'login',
      inviteDigest: q.invite ? digest(q.invite) : undefined,
    });
    return reply.redirect(url);
  });

  app.get('/api/v1/auth/oidc/callback', async (req, reply) => {
    return reply.redirect(await completeCallback(c, req.url));
  });

  app.post('/api/v1/auth/oidc/redeem', async (req, reply) => {
    const redeemed = await redeemCode(c, redeemBody.parse(c.body(req)));
    return 'token' in redeemed && 'session' in redeemed ? deliverSession(req, reply, redeemed) : redeemed;
  });

  app.post('/api/v1/auth/step-up/start', async req => {
    const actor = await auth.actor(req);
    requireValue(actor.credentialKind === 'session', 'Human session required', 403);
    const b = stepUpBody.parse(c.body(req));
    // A membership confirms through this workspace's provider with the person's own linked identity.
    const member = await store.get('user', actor.id, actor);
    const user = member && (await personOf(store, actor, member));
    const usable = async (providerId: string) =>
      (user?.identities ?? []).some((i: RecordData) => i.providerId === providerId)
        ? await enabledProvider(c, actor, providerId)
        : undefined;
    const wanted = b.provider ?? actor.sessionProvider ?? user?.identities?.[0]?.providerId;
    const provider = wanted && (await usable(wanted));
    requireValue(provider, 'No linked identity provider can confirm this action', 409);
    const identity = user?.identities?.find((i: RecordData) => i.providerId === provider.id);
    const url = await beginFlow(c, {
      scope: actor,
      provider,
      client: b.client,
      challenge: b.challenge,
      popup: b.popup,
      purpose: 'step-up',
      actor,
      stepUpPurpose: b.purpose,
      loginHint: identity?.email || undefined,
      tenant: tenantOf(identity?.issuer),
    });
    return { url, provider: publicProvider(provider) };
  });

  app.post('/api/v1/auth/logout', async (req, reply) => {
    const actor = await auth.actor(req);
    const providerLogout = await providerLogoutUrl(c, actor);
    // Signing out ends the person's private chats here, whether or not the client managed to end them itself.
    if (actor.credentialKind === 'session') await new PrivateChats(c).endAllOf(actor, 'private-chat-signed-out');
    await auth.logout(actor);
    clearSessionCookie(req, reply);
    return { ok: true, ...(providerLogout && { providerLogoutUrl: providerLogout }) };
  });

  backchannelLogoutRoutes(c);
}

/** For multi-tenant Entra: the tenant the account signed in from, read back from its stored issuer. */
function tenantOf(issuer?: string) {
  return issuer?.match(/\/([0-9a-f-]{36})\/v2\.0$/i)?.[1];
}
