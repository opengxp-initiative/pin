import { humanOnlyScopes, requireTokenParents } from './auth-tokens.ts';
import { requireAdministrator } from './admin-areas.ts';
import { randomBytes } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { noteActor } from './logging.ts';
import { Store, digest, id, requireValue, demoScope, scopeOf, type RecordData, type Scope, type Db } from './store.ts';
import type { Policy } from '@pin/core';
import { requireAdmitted } from './model-routing.ts';
import type { Config } from './config.ts';
import { effectivePolicy, groupRulesOf, isPerson } from './group-policy.ts';
import { resolveApproved, sameRoute } from './registry-model.ts';
import { seedRegistry, type RegistrySeed } from './registry-seed.ts';
import { grantScopeOnce } from './scope-backfill.ts';
import { requireFreshAuth, type FreshAuth } from './fresh-auth.ts';
import { personActive, personIdOf, personOf } from './memberships.ts';
import { withGroupGrants } from './group-grants.ts';
import { passwordPermitted, readIdentitySettings } from './identity-settings.ts';
import { presentedToken, requireCsrf } from './session-cookie.ts';
import { AuthFailures, ConfirmationThrottle } from './auth-failures.ts';
import { SessionLifetime, absoluteMs } from './session-policy.ts';
import { hashPassword, hashPasswordSync, verifyPassword } from './passwords.ts';
import type { FreshProof } from '@pin/core';
export const defaultPolicy: Policy = {
  version: 1,
  localOnly: false,
  models: ['deepseek', 'local'],
  presets: ['general', 'completeness', 'application'],
  tools: ['documents.read', 'documents.analyze', 'documents.write', 'apps.lookup', 'apps.write', 'apps.browser'],
  destinations: ['fixture', 'granted-folder'],
};
const allScopes = [
  'runs:read',
  'runs:write',
  'sources:write',
  'proposals:write',
  'gates:decide',
  'commands:execute',
  'evidence:read',
  'policy:write',
  'devices:pair',
  'admin:keys',
  'agents:propose',
  'mcp:tools',
];
export { humanOnlyScopes } from './auth-tokens.ts';
export const bootstrapPasswordRule = 'Password must have at least 16 characters';
export class Auth {
  private lifetime: SessionLifetime;
  private failures: AuthFailures;
  readonly confirmations: ConfirmationThrottle;
  constructor(
    private store: Store,
    private config: Pick<Config, 'bootstrapPassword' | 'env' | 'testProvider'>,
  ) {
    this.lifetime = new SessionLifetime(store);
    this.failures = new AuthFailures(store);
    this.confirmations = new ConfirmationThrottle(store);
  }
  async seed() {
    const password = this.config.bootstrapPassword;
    requireValue(password && password.length >= 16, 'Set PIN_BOOTSTRAP_PASSWORD with at least 16 characters', 500);
    if (!(await this.store.get('workspace', demoScope.workspace, demoScope)))
      await this.store.put(
        'workspace',
        { id: demoScope.workspace, tenant: demoScope.tenant, name: 'Demo workspace' },
        demoScope,
      );
    for (const role of ['admin', 'employee', 'reviewer']) {
      if (await this.store.get('user', role, demoScope)) continue;
      const name = role === 'admin' ? 'Pin Administrator' : role === 'employee' ? 'Demo Employee' : 'Demo Reviewer';
      await this.store.put('user', this.newHuman({ id: role, name, role, password }, demoScope), demoScope);
    }
    await this.seedDefaults(demoScope, undefined, 'bootstrap');
    await grantScopeOnce(this.store, 'agents:propose');
    await grantScopeOnce(this.store, 'mcp:tools');
  }
  /** Policy and Registry defaults every workspace starts with. Idempotent; pass `tx` to join a transaction. */
  async seedDefaults(scope: Scope, tx?: Db, mode: RegistrySeed = 'workspace') {
    if (!(await this.store.get('policy', 'policy', scope, tx))) {
      const policy = mode === 'iq-oq' ? { ...defaultPolicy, models: ['oq-screening'] } : defaultPolicy;
      await this.store.put('policy', { id: 'policy', ...policy }, scope, tx);
    }
    await seedRegistry(this.store, scope, this.config.env, tx, mode);
  }
  /** The scopes a role carries. Roles from an identity provider go through the same table. */
  scopesFor(role: string) {
    return role === 'employee'
      ? allScopes.filter(s => !['gates:decide', 'policy:write', 'admin:keys'].includes(s))
      : role === 'reviewer'
        ? allScopes.filter(s => !['policy:write', 'admin:keys'].includes(s))
        : allScopes;
  }
  newHuman(input: { id: string; name: string; role: string; password: string }, scope: Scope) {
    const scopes = this.scopesFor(input.role);
    return {
      id: input.id,
      name: input.name,
      role: input.role,
      workspace: scope.workspace,
      active: true,
      password: hashPasswordSync(input.password),
      scopes,
    };
  }
  async login(username: string, password: string) {
    // Usernames are globally unique (migration 0005), so the workspace is the user's own.
    const found = await this.store.locate('user', username);
    const user = found?.data;
    // An unknown username is hashed against a dummy, so the response time does not tell whether it exists.
    const check = await verifyPassword(user, password);
    const valid = user?.active && check.valid;
    if (!valid) await this.failures.record(user, found?.scope.workspace, 'invalid-credentials');
    requireValue(valid, 'Invalid credentials', 401);
    if (check.outdated) await this.rehash(found!.scope, user.id, user.password, password);
    const settings = await readIdentitySettings(this.store, found!.scope);
    const permitted = passwordPermitted(settings, user.id);
    if (!permitted) await this.failures.record(user, found!.scope.workspace, 'password-sign-in-disabled');
    requireValue(permitted, 'Password sign-in is disabled for this workspace; use your organization account', 403);
    return this.startSession(user, found!.scope);
  }
  /** Replaces a legacy hash after a successful sign-in, unless the password changed meanwhile. */
  private async rehash(scope: Scope, userId: string, previous: string, password: string) {
    const hashed = await hashPassword(password);
    await this.store.transaction(async tx => {
      await tx.query(`SELECT 1 FROM records WHERE kind='user' AND workspace=$1 AND id=$2 FOR UPDATE`, [
        scope.workspace,
        userId,
      ]);
      const user = await this.store.get('user', userId, scope, tx);
      if (!user || user.password !== previous) return;
      const { salt: _salt, ...rest } = user;
      await this.store.put('user', { ...rest, password: hashed }, scope, tx);
    });
  }
  /**
   * Opens a Pin session. SSO sessions record the provider, subject, `sid` and authentication time, never tokens.
   * `from` is the session a handoff continues (session-handoff.ts): the new one keeps its sign-in method and SSO
   * session, so a provider logout ends both, and never outlives it.
   */
  async startSession(
    user: RecordData,
    scope: Scope,
    sso?: { provider: string; sub: string; issuer?: string; sid?: string; authTime?: string; amr?: string[] },
    from?: RecordData,
  ) {
    const token = randomBytes(32).toString('base64url');
    const settings = await readIdentitySettings(this.store, scope);
    const now = Date.now();
    const expiresAt = Math.min(now + absoluteMs(settings), from?.expiresAt ?? Infinity);
    const inherited = from && {
      method: from.method ?? 'password',
      ...Object.fromEntries(
        ['provider', 'sub', 'issuer', 'sid', 'authTime', 'amr']
          .filter(k => from[k] !== undefined)
          .map(k => [k, from[k]]),
      ),
      handoffFrom: from.id,
    };
    await this.store.put(
      'credential',
      {
        id: digest(token),
        actorId: user.id,
        kind: 'session',
        scopes: user.scopes,
        issuedAt: now,
        lastActiveAt: now,
        expiresAt,
        ...(inherited ?? (sso ? { method: 'oidc', ...sso } : { method: 'password' })),
      },
      scope,
    );
    await this.store.event(
      user,
      'auth.login',
      inherited
        ? { method: 'handoff', from: inherited.method }
        : sso
          ? { method: 'oidc', provider: sso.provider, authTime: sso.authTime }
          : {},
    );
    const session = { expiresAt: new Date(expiresAt).toISOString(), idleTimeoutMinutes: settings.sessionIdleMinutes };
    return { token, actor: { ...this.publicActor(user), tenant: scope.tenant }, session };
  }
  /** Ends the caller's own Pin session. */
  async logout(actor: RecordData) {
    const credential = await this.store.get('credential', actor.credentialId, scopeOf(actor));
    if (credential)
      await this.store.put('credential', { ...credential, revoked: true, revokedReason: 'logout' }, scopeOf(actor));
    await this.store.event(actor, 'auth.logout', {});
  }
  /** Proves the human is present now: a password, or an OIDC step-up ticket bound to `purpose`. */
  requireFreshAuth(actor: RecordData, proof: FreshProof, purpose: string): Promise<FreshAuth> {
    return requireFreshAuth(this.store, this, actor, proof, purpose);
  }
  async actor(request: FastifyRequest, scope?: string) {
    const { token, via } = presentedToken(request);
    requireValue(token, 'Authentication required', 401);
    if (via === 'cookie') requireCsrf(request);
    // The credential digest is a bearer secret: it is the only record found without a workspace.
    const found = await this.store.locate('credential', digest(token));
    const credential = found?.data;
    requireValue(
      credential && !credential.revoked && credential.expiresAt > Date.now(),
      'Expired or revoked authentication',
      401,
    );
    const home = await this.store.scopeFor(found!.scope.workspace);
    requireValue(home && home.tenant === found!.scope.tenant, 'Expired or revoked authentication', 401);
    const user = await this.store.get('user', credential.actorId, home);
    requireValue(user?.active && user.workspace === home.workspace, 'Identity revoked', 403);
    requireValue(await personActive(this.store, home, user), 'Identity revoked', 403);
    // Human sessions lock when idle; app, device and schedule credentials keep their own fixed lifetimes.
    const session = credential.kind === 'session' ? await this.lifetime.enforce(request, credential, home) : undefined;
    await requireTokenParents(this.store, home, credential);
    let permitted = user.scopes;
    if (credential.kind === 'delegated-api') {
      const delegation = await this.store.get('delegation', credential.delegationId, home);
      const client = await this.store.get('user', credential.clientId, home);
      requireValue(
        delegation &&
          !delegation.revoked &&
          delegation.expiresAt > Date.now() &&
          client?.active &&
          client.kind === 'api' &&
          client.workspace === user.workspace,
        'Delegation revoked',
        403,
      );
      permitted = permitted.filter((s: string) => client.scopes.includes(s) && delegation.scopes.includes(s));
    }
    const scopes = credential.scopes.filter((s: string) => permitted.includes(s));
    requireValue(!scope || scopes.includes(scope), 'Caller scope does not permit operation', 403);
    const actor = {
      // Effective duties and areas: the user's own plus their groups' grants, read now (group-grants.ts).
      ...this.publicActor(await withGroupGrants(this.store, home, user)),
      tenant: home.tenant,
      scopes,
      credentialKind: credential.kind,
      sessionMethod: credential.method ?? 'password',
      sessionProvider: credential.provider as string | undefined,
      sessionTransport: via,
      delegationId: credential.delegationId,
      deviceId: credential.deviceId,
      clientId: credential.clientId ?? (credential.kind === 'api' ? user.id : undefined),
    };
    noteActor(request, actor);
    Object.defineProperties(actor, {
      credentialId: { value: credential.id },
      requiredScope: { value: scope },
      session: { value: session },
    });
    return actor;
  }
  async apiKey(actor: RecordData, name: string, scopes: string[], reason: string) {
    requireAdministrator(actor, 'integrations');
    // An integrations administrator cannot hand an app more than they hold themselves.
    requireValue(
      actor.role === 'admin' || scopes.every(s => actor.scopes.includes(s)),
      'You can only grant scopes you hold',
      403,
    );
    requireValue(
      scopes.length > 0 && scopes.every(s => allScopes.includes(s) && !humanOnlyScopes.includes(s)),
      'Invalid API scopes',
    );
    const apiActor = {
      id: id(),
      name,
      kind: 'api',
      role: 'employee',
      workspace: actor.workspace,
      active: true,
      scopes,
    };
    await this.store.put('user', apiActor, scopeOf(actor));
    const token = randomBytes(32).toString('base64url');
    await this.store.put(
      'credential',
      { id: digest(token), actorId: apiActor.id, kind: 'api', scopes, expiresAt: Date.now() + 30 * 86400000 },
      scopeOf(actor),
    );
    await this.store.event(actor, 'api-key.created', { actorId: apiActor.id, name, scopes, reason });
    return { token, actor: this.publicActor(apiActor) };
  }
  /** The workspace's own policy. Pass the actor or a scope. */
  /** The workspace policy as administrators set it. Use `policy` for what one person may do. */
  async workspacePolicy(scope: Scope, tx?: Db) {
    return (await this.store.get('policy', 'policy', scope, tx))!;
  }
  /** The policy that applies: for a person, the workspace policy narrowed by their groups' rules (group-policy.ts). */
  async policy(scope: Scope | RecordData, tx?: Db): Promise<Policy> {
    const base = (await this.workspacePolicy(scope as Scope, tx)) as Policy;
    if (!isPerson(scope)) return base;
    return effectivePolicy(base, await groupRulesOf(this.store, scope as Scope, (scope as RecordData).id, tx));
  }
  async authorize(actor: RecordData, run: RecordData, tool?: string) {
    // Defence in depth: the scoped reads below already stay inside the actor's workspace.
    requireValue(run.workspace === actor.workspace, 'Workspace access denied', 403);
    const home = scopeOf(actor);
    const member = await this.store.get('user', actor.id, home);
    requireValue(member?.active && member.workspace === actor.workspace, 'Current membership revoked', 403);
    requireValue(await personActive(this.store, home, member), 'Current membership revoked', 403);
    const credential = await this.store.get('credential', actor.credentialId ?? '', home);
    requireValue(
      credential && !credential.revoked && credential.expiresAt > Date.now(),
      'Current credential revoked or expired',
      403,
    );
    await requireTokenParents(this.store, home, credential);
    let scopes = member.scopes.filter((s: string) => credential.scopes.includes(s));
    if (actor.clientId) {
      const client = await this.store.get('user', actor.clientId, home);
      requireValue(client?.active && client.workspace === actor.workspace, 'API client revoked', 403);
      scopes = scopes.filter((s: string) => client.scopes.includes(s));
      if (actor.delegationId) {
        const delegation = await this.store.get('delegation', actor.delegationId, home);
        requireValue(
          delegation && !delegation.revoked && delegation.expiresAt > Date.now(),
          'Delegation revoked at dispatch',
          403,
        );
        scopes = scopes.filter((s: string) => delegation.scopes.includes(s));
      }
    }
    requireValue(!actor.requiredScope || scopes.includes(actor.requiredScope), 'Current scope revoked', 403);
    // Read at dispatch: a group rule added since the run started applies now.
    const policy = await this.policy(actor);
    requireValue(!tool || policy.tools.includes(tool), 'Tool revoked or forbidden', 403);
    return policy;
  }
  /** Currently approved Registry revision for the route; there is no fallback. */
  async route(route: string, scope: Scope) {
    return resolveApproved(this.store, scope, route);
  }
  async model(actor: RecordData, run: RecordData) {
    const policy = await this.authorize(actor, run);
    requireValue(actor.scopes.includes('runs:write'), 'Model dispatch scope denied', 403);
    requireValue(
      policy.models.includes(run.model) && (run.preset === 'agent' || policy.presets.includes(run.preset)),
      'Model or preset is not approved',
      403,
    );
    const route = await this.route(run.model, scopeOf(actor));
    requireAdmitted(route, policy, this.config.testProvider);
    requireValue(
      !run.modelConfig || sameRoute(run.modelConfig, route),
      'Registered model route changed; create a new run',
      409,
    );
    return policy;
  }
  async reauthenticate(actor: RecordData, password: string) {
    // A membership in another workspace confirms with the person's own password, held in their home workspace.
    const member = await this.store.get('user', actor.id, scopeOf(actor));
    const user = member && (await personOf(this.store, scopeOf(actor), member));
    requireValue(
      user?.password && password && password.length <= 300,
      'Human credential reauthentication required',
      401,
    );
    requireValue((await verifyPassword(user, password)).valid, 'Reauthentication failed', 401);
  }
  publicActor(user: RecordData) {
    return {
      id: user.id,
      name: user.name,
      role: user.role,
      // Separate duty roles ('privacy', 'legal', 'qa') assigned by an admin. They grant no access to chats.
      roles: (user.roles ?? []) as string[],
      // Administration areas held without the full administrator role (see admin-areas.ts).
      adminAreas: (user.adminAreas ?? []) as string[],
      // The tenant-level person; equal to `id` in the person's home workspace.
      personId: personIdOf(user),
      workspace: user.workspace,
      scopes: user.scopes,
    };
  }
}
