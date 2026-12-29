import { appTokenRoutes } from './auth-tokens.ts';
import { assignedRuns } from './run-queries.ts';
import { z } from 'zod';
import type { ResolvedModelRoute } from '@pin/core';
import { requireValue, type RecordData } from './store.ts';
import { readTrail, trailPage } from './trail-view.ts';
import { Context } from './context.ts';
import { adminWriter } from './admin-guard.ts';
import { defaultRoutes, isEligible, servesLocalOnly } from './model-routing.ts';
import { listApproved, resolveApproved, routeKey, routeLabel } from './registry-model.ts';
import { grantRoutes } from './grants.ts';
import { oidcRoutes } from './oidc-routes.ts';
import { identityAdminRoutes } from './identity-admin.ts';
import { readIdentitySettings, passwordPermitted } from './identity-settings.ts';
import { publicProvider, type Provider } from './oidc-providers.ts';
import { deliverSession } from './session-cookie.ts';
import { scimRoutes } from './scim-routes.ts';
import { personOf } from './memberships.ts';
import { membershipRoutes } from './membership-routes.ts';
import { accessRoutes } from './access-admin.ts';
import { personAdminRoutes } from './person-admin.ts';
import { PrivateChats, privateChatSettings } from './private-chat.ts';
export function identityRoutes(c: Context) {
  new IdentityRoutes(c).routes();
  oidcRoutes(c);
  appTokenRoutes(c);
  identityAdminRoutes(c);
  scimRoutes(c);
  grantRoutes(c);
  membershipRoutes(c);
  accessRoutes(c);
  personAdminRoutes(c);
}

class IdentityRoutes {
  constructor(private c: Context) {}

  routes() {
    const app = this.c.app;
    app.post('/api/v1/auth/login', (req, reply) => this.login(req, reply));
    app.get('/api/v1/me', req => this.me(req));
    app.get('/api/v1/budget', req => this.budget(req));
    app.get('/api/v1/policy', req => this.policy(req));
    app.put('/api/v1/policy', req => this.updatePolicy(req));
    app.post('/api/v1/api-keys', req => this.createApiKey(req));
    app.get('/api/v1/reviews', req => this.reviews(req));
    app.get('/api/v1/trail', req => this.trail(req));
  }

  private async login(req: any, reply: any) {
    const c = this.c;
    const b = z.object({ username: z.string().max(100), password: z.string().max(300) }).parse(c.body(req));
    return deliverSession(req, reply, await c.auth.login(b.username, b.password));
  }

  private async me(req: any) {
    const c = this.c;
    const actor = await c.auth.actor(req);
    const policy = await c.auth.policy(actor);
    const routes = (await listApproved(c.store, actor)).filter(r => isEligible(r, policy, c.config.testProvider));
    return {
      actor,
      policy,
      inkExport: Boolean(c.config.inkSigningKeyFile && c.anchors.enabled),
      presets: policy.presets,
      models: routes.map(r => r.route),
      modelRoutes: await Promise.all(routes.map(r => this.publicRoute(actor, r))),
      defaultModels: await defaultRoutes(c.store, actor, policy, c.config.testProvider),
      privateChat: await new PrivateChats(c).availability(actor, policy),
      budget: await c.budget.status(actor),
      desktop: false,
      signIn: await this.signIn(actor),
      session: sessionOf(actor),
    };
  }

  /** How this person can prove themselves again: a local password, and/or a linked provider. */
  private async signIn(actor: any) {
    const c = this.c;
    const member = await c.store.get('user', actor.id, actor);
    const user = member && (await personOf(c.store, actor, member));
    const settings = await readIdentitySettings(c.store, actor);
    const linked = new Set<string>((user?.identities ?? []).map((i: RecordData) => i.providerId));
    const providers = ((await c.store.list('idp', actor)) as Provider[]).filter(
      p => linked.has(p.id) && p.enabled && !p.deleted,
    );
    return {
      method: actor.sessionMethod,
      provider: actor.sessionProvider ?? null,
      email: user?.email ?? null,
      passwordConfirm: Boolean(user?.password) && passwordPermitted(settings, actor.id),
      confirmWith: providers.map(publicProvider),
    };
  }

  private async budget(req: any) {
    const c = this.c;
    const actor = await c.auth.actor(req, 'runs:read');
    return c.budget.status(actor);
  }

  private async policy(req: any) {
    const c = this.c;
    const actor = await c.auth.actor(req);
    // The workspace policy itself, which administrators edit; /me carries what this person may use.
    return c.auth.workspacePolicy(actor);
  }

  private async updatePolicy(req: any) {
    const c = this.c;
    const { actor, body: b } = await adminWriter(
      c,
      req,
      {
        id: z.literal('policy').optional(),
        version: z.number().int(),
        localOnly: z.boolean(),
        models: z.array(routeKey).max(50),
        presets: z.array(z.enum(['general', 'completeness', 'application'])),
        tools: z.array(
          z.enum([
            'documents.read',
            'documents.analyze',
            'documents.write',
            'apps.lookup',
            'apps.write',
            'apps.browser',
          ]),
        ),
        destinations: z.array(z.enum(['fixture', 'granted-folder'])),
        defaultModels: z.object({ chat: routeKey, documents: routeKey, apps: routeKey }).partial().strict().optional(),
        privateChat: z
          .object({ enabled: z.boolean(), maxIdleMinutes: z.number().int().min(5).max(240).optional() })
          .strict()
          .optional(),
      },
      'models',
    );
    return c.store.exclusive(async tx => {
      const previous = (await c.store.get('policy', 'policy', actor, tx))!;
      requireValue(b.version === previous.version, 'Policy changed; reload before editing', 409);
      for (const route of b.models.filter(m => !previous.models.includes(m)))
        await resolveApproved(c.store, actor, route, tx);
      await this.checkDefaultModels(actor, b, tx);
      const { reason, password: _p, proof: _q, ...settings } = b;
      // A client that does not know the setting keeps it as it was.
      const privateChat = settings.privateChat ?? previous.privateChat;
      const policy = { ...settings, ...(privateChat && { privateChat }), id: 'policy', version: previous.version + 1 };
      await c.store.put('policy', policy, actor, tx);
      await c.store.event(actor, 'policy.updated', { previous, policy, reason }, undefined, tx);
      // Turning private chat off ends every open private chat now: their content is erased, not kept.
      if (privateChatSettings(previous).enabled && !privateChatSettings(policy).enabled)
        await new PrivateChats(c).endWorkspace(actor, actor, 'private-chat-disabled', tx);
      return policy;
    });
  }

  // Defaults must be approved Registry routes that this very policy lists and permits.
  private async checkDefaultModels(
    actor: any,
    b: { models: string[]; localOnly: boolean; defaultModels?: any },
    tx: any,
  ) {
    for (const route of Object.values<string>(b.defaultModels ?? {})) {
      requireValue(b.models.includes(route), 'Default model must be listed in policy models');
      const resolved = await resolveApproved(this.c.store, actor, route, tx);
      requireValue(
        !b.localOnly || servesLocalOnly(resolved),
        'Local-only policy requires a company-private, operator-attested default model',
      );
    }
  }

  private async publicRoute(actor: any, r: ResolvedModelRoute) {
    const revision = await this.c.store.get('model-revision', r.revisionId, actor);
    return { ...publicRoute(r), label: routeLabel(r, revision?.label) };
  }

  private async createApiKey(req: any) {
    const c = this.c;
    const { actor, body: b } = await adminWriter(
      c,
      req,
      { name: z.string().min(1).max(100), scopes: z.array(z.string()).max(20) },
      'integrations',
    );
    return c.auth.apiKey(actor, b.name, b.scopes, b.reason);
  }

  private async reviews(req: any) {
    const c = this.c;
    const actor = await c.auth.actor(req, 'gates:decide');
    requireValue(actor.credentialKind === 'session', 'Human reviewer required', 403);
    const runs = await assignedRuns(c.store, actor);
    const ids = new Set(runs.map(r => r.id));
    await c.store.event(actor, 'review.queue-inspected', { purpose: 'assigned-controlled-review', count: runs.length });
    return { runs, proposals: (await c.store.list('proposal', actor)).filter(p => ids.has(p.runId)) };
  }

  private async trail(req: any) {
    const c = this.c;
    const actor = await c.auth.actor(req, 'evidence:read');
    const { after, limit } = trailPage(req.query as RecordData);
    return readTrail(c.store, actor, after, limit);
  }
}

/** A human session's lifetimes and how it travels; null for app and device credentials. */
function sessionOf(actor: RecordData) {
  const session = actor.session as RecordData | undefined;
  return session ? { ...session, transport: actor.sessionTransport } : null;
}

const publicRoute = (r: ResolvedModelRoute) => ({
  route: r.route,
  modelId: r.modelId,
  location: r.location,
  trust: r.trust,
  provenanceKind: r.provenanceKind,
  provenance: r.provenance,
  dataLocation: r.dataLocation,
  version: r.version,
  // The most an agent or run may ask for on this route; the agent form shows it next to the output-cap field.
  maxOutputTokens: r.maxOutputTokens,
});
