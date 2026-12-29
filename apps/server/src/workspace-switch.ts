import { randomBytes } from 'node:crypto';
import type { Context } from './context.ts';
import { readIdentitySettings, passwordPermitted } from './identity-settings.ts';
import { membershipId, personIdOf } from './memberships.ts';
import { issuersOf } from './oidc-logout.ts';
import type { Provider } from './oidc-providers.ts';
import { absoluteMs } from './session-policy.ts';
import { PrivateChats } from './private-chat.ts';
import { digest, requireValue, type Actor, type Db, type RecordData, type Scope } from './store.ts';

const notMember = 'You are not a member of this workspace';
type Target = { scope: Scope; user: RecordData; name: string };

/**
 * Moves a signed-in person's session to another workspace they belong to. The session stays bound to one workspace:
 * the current credential is revoked and a new one is issued for the target membership, keeping the original sign-in
 * time, so switching never extends the absolute session lifetime. Both workspaces' Trails record the switch.
 */
export class WorkspaceSwitch {
  constructor(private c: Context) {}

  async run(actor: Actor, workspace: string) {
    requireValue(actor.credentialKind === 'session', 'Only a signed-in person can switch workspace', 403);
    requireValue(workspace !== actor.workspace, 'You are already in this workspace', 409);
    const target = await this.membership(actor, workspace);
    const switched = await this.c.store.exclusive(async tx => {
      const current = await this.c.store.get('credential', actor.credentialId, actor, tx);
      requireValue(current?.kind === 'session' && !current.revoked, 'Expired or revoked authentication', 401);
      await this.requireSignInAccepted(target, current, tx);
      return this.rebind(actor, current, target, tx);
    });
    // Leaving the workspace ends its private chats; the client's own end call would carry the revoked session.
    await new PrivateChats(this.c).endAllOf(actor, 'private-chat-workspace-switched');
    return switched;
  }

  /** The caller's own active membership in `workspace`, re-read from the server. Every refusal looks the same. */
  async membership(actor: Actor, workspace: string): Promise<Target> {
    const scope = await this.c.store.scopeFor(workspace);
    requireValue(scope && scope.tenant === actor.tenant, notMember, 403);
    const personId = personIdOf(actor);
    const id = (await this.homeOf(actor, personId)) === workspace ? personId : membershipId(personId, workspace);
    const user = await this.c.store.get('user', id, scope);
    requireValue(user?.active && user.kind !== 'api' && personIdOf(user) === personId, notMember, 403);
    const record = await this.c.store.get('workspace', workspace, scope);
    return { scope, user, name: record?.name ?? workspace };
  }

  private async homeOf(actor: Actor, personId: string) {
    if (personId === actor.id) return actor.workspace;
    return (await this.c.store.get('user', actor.id, actor))?.homeWorkspace as string | undefined;
  }

  /** The target's sign-in rules apply: an SSO-only workspace does not admit a password session, nor a foreign IdP. */
  private async requireSignInAccepted(target: Target, session: RecordData, tx: Db) {
    const settings = await readIdentitySettings(this.c.store, target.scope, tx);
    if (session.method !== 'oidc') {
      requireValue(
        passwordPermitted(settings, target.user.id),
        `${target.name} requires sign-in with your organization account`,
        403,
      );
      return;
    }
    if (settings.allowPassword) return;
    const providers = (await this.c.store.list('idp', target.scope, tx)) as Provider[];
    const accepted = providers.some(
      p => p.enabled && !p.deleted && issuersOf(p, this.c.config.oidc).includes(session.issuer),
    );
    requireValue(accepted, `${target.name} does not accept the identity provider you signed in with`, 403);
  }

  private async rebind(actor: Actor, current: RecordData, target: Target, tx: Db) {
    const now = Date.now();
    const settings = await readIdentitySettings(this.c.store, target.scope, tx);
    const issuedAt = current.issuedAt ?? now;
    const expiresAt = Math.min(current.expiresAt, issuedAt + absoluteMs(settings));
    requireValue(expiresAt > now, `Your sign-in is older than ${target.name} allows; sign in again`, 401);
    const { id: _id, revoked: _r, revokedReason: _rr, ...carried } = current;
    await this.c.store.put('credential', { ...current, revoked: true, revokedReason: 'workspace-switch' }, actor, tx);
    const token = randomBytes(32).toString('base64url');
    await this.c.store.put(
      'credential',
      {
        ...carried,
        id: digest(token),
        actorId: target.user.id,
        scopes: target.user.scopes,
        issuedAt,
        lastActiveAt: now,
        expiresAt,
        // Where the person authenticated: IdP logout and provider sign-out follow the session here.
        signedInWorkspace: current.signedInWorkspace ?? actor.workspace,
        switchedFrom: actor.workspace,
      },
      target.scope,
      tx,
    );
    await this.record(actor, target, current.method ?? 'password', tx);
    const session = { expiresAt: new Date(expiresAt).toISOString(), idleTimeoutMinutes: settings.sessionIdleMinutes };
    return { token, actor: { ...this.c.auth.publicActor(target.user), tenant: target.scope.tenant }, session };
  }

  // Both Trails: the source shows where its session went, the target where this one came from.
  private async record(actor: Actor, target: Target, method: string, tx: Db) {
    const personId = personIdOf(actor);
    const to = target.scope.workspace;
    await this.c.store.event(
      actor,
      'auth.workspace-switched',
      { from: actor.workspace, to, personId, method },
      undefined,
      tx,
    );
    const entered = { id: target.user.id, workspace: to, credentialKind: 'session' };
    await this.c.store.event(
      entered,
      'auth.workspace-switched',
      { from: actor.workspace, to, personId, method },
      undefined,
      tx,
    );
  }
}
