import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Context } from './context.ts';
import { holdsArea, requireAdministrator, type AdminArea } from './admin-areas.ts';
import type { Duty } from './duties.ts';
import { revokeUserAccess } from './identity-revoke.ts';
import { canManagePrivacy } from './privacy-routes.ts';
import { requireValue, type Actor, type Db, type RecordData, type Scope } from './store.ts';
import { Usecases } from './usecases.ts';

const secret = z.string().min(24).max(300);
export const provisionShape = {
  passwords: z.object({ admin: secret, requester: secret, reviewer: secret }).strict(),
};
type Passwords = z.infer<typeof provisionShape.passwords>;

/**
 * The three synthetic people an OQ needs: an administrator, a requester and an independent reviewer. The
 * "administrator" is never a full administrator: it holds only the areas below that its creator holds too.
 */
const roles = { admin: 'employee', requester: 'employee', reviewer: 'reviewer' } as const;
type Person = keyof typeof roles;

/**
 * What the runner's administrator provably calls (scripts/iq-oq): reports and the Trail (quality), the policy
 * (models), a cap (budgets), a webhook and its deliveries (integrations), and screening rules (privacy duty).
 */
const RUNNER_AREAS: AdminArea[] = ['quality', 'models', 'budgets', 'integrations'];
const LEAST_PRIVILEGE =
  'Least privilege: the areas the IQ/OQ runner needs, limited to those the creator holds in the parent workspace';

export const qualificationUsers = (workspace: string): Record<Person, string> => ({
  admin: `${workspace}-admin`,
  requester: `${workspace}-requester`,
  reviewer: `${workspace}-reviewer`,
});

/** Dated, unique and short enough for usernames (40 characters): iqoq-20261004t183000-1a2b. */
const workspaceIdAt = (now: Date) =>
  `iqoq-${now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, '')
    .toLowerCase()}-${randomBytes(2).toString('hex')}`;

/**
 * A dedicated, labelled workspace per OQ run, so qualification never writes into a customer's working workspace.
 * It keeps its own Trail chain as retained evidence; closing it deactivates the synthetic accounts.
 */
export class QualificationWorkspaces {
  constructor(private c: Context) {}

  async provision(actor: Actor, passwords: Passwords, reason: string, tx: Db) {
    const now = new Date();
    const id = workspaceIdAt(now);
    const scope: Scope = { workspace: id, tenant: actor.tenant };
    const users = qualificationUsers(id);
    for (const name of Object.values(users))
      requireValue(!(await this.c.store.locate('user', name, tx)), 'Qualification username is not available', 409);
    const record = {
      id,
      tenant: actor.tenant,
      name: `IQ/OQ qualification ${now.toISOString()}`,
      createdAt: now.toISOString(),
      createdBy: actor.id,
      qualification: { kind: 'iq-oq', parentWorkspace: actor.workspace, reason },
    };
    await this.c.store.put('workspace', record, scope, tx);
    const grant = grantFor(actor);
    for (const person of Object.keys(roles) as Person[])
      await this.c.store.put('user', this.person(users, person, passwords[person], scope, grant), scope, tx);
    // Set-up runs as the system actor, recorded in the new workspace's own Trail.
    const system = { id: 'bootstrap', workspace: id };
    await this.c.store.event(
      system,
      'workspace.created',
      { id, name: record.name, adminId: null, purpose: 'iq-oq', reason },
      undefined,
      tx,
    );
    await this.c.store.event(
      system,
      'user.admin-areas-changed',
      { userId: users.admin, previous: [], ...grant, grantedFor: actor.id, basis: LEAST_PRIVILEGE, reason },
      undefined,
      tx,
    );
    await this.c.auth.seedDefaults(scope, tx, 'iq-oq');
    await new Usecases(this.c).seed(scope, [users.reviewer], 'bootstrap', tx);
    await this.c.store.event(
      actor,
      'iq-oq.workspace-created',
      { workspaceId: id, users, ...grant, reason },
      undefined,
      tx,
    );
    return { workspace: id, name: record.name, users, ...grant };
  }

  /**
   * Makes the synthetic administrator a full administrator. Only a full administrator of the parent workspace may,
   * so this never creates more authority than its caller already has.
   */
  async promote(actor: Actor, id: string, reason: string, tx: Db) {
    requireAdministrator(actor);
    const { scope, record } = await this.owned(actor, id, tx);
    requireValue(!record.closedAt, 'Qualification workspace is closed', 409);
    const userId = qualificationUsers(id).admin;
    const user = await this.c.store.get('user', userId, scope, tx);
    requireValue(user?.active, 'Qualification administrator not found', 404);
    requireValue(user.role !== 'admin', 'Already a full administrator', 409);
    const promoted = { ...user, role: 'admin', roles: [], adminAreas: [], scopes: this.c.auth.scopesFor('admin') };
    await this.c.store.put('user', promoted, scope, tx);
    const change = { userId, previous: user.role, role: 'admin', reason, grantedBy: actor.id };
    await this.c.store.event({ id: actor.id, workspace: id }, 'user.role-changed', change, undefined, tx);
    await this.c.store.event(actor, 'iq-oq.full-admin-granted', { workspaceId: id, userId, reason }, undefined, tx);
    return { workspace: id, userId, role: 'admin' };
  }

  /** Deactivates the synthetic accounts and revokes their access. Records and the Trail stay. */
  async close(actor: Actor, id: string, reason: string, tx: Db) {
    const { scope, record } = await this.owned(actor, id, tx);
    requireValue(!record.closedAt, 'Qualification workspace is already closed', 409);
    const revoked: RecordData = {};
    for (const userId of Object.values(qualificationUsers(id))) {
      const user = await this.c.store.get('user', userId, scope, tx);
      if (!user) continue;
      await this.c.store.put('user', { ...user, active: false }, scope, tx);
      revoked[userId] = await revokeUserAccess(this.c, scope, userId, 'IQ/OQ workspace closed', tx);
    }
    const closedAt = new Date().toISOString();
    await this.c.store.put('workspace', { ...record, closedAt, closedBy: actor.id }, scope, tx);
    await this.c.store.event(
      { id: actor.id, workspace: id },
      'workspace.closed',
      { closedBy: actor.id },
      undefined,
      tx,
    );
    await this.c.store.event(actor, 'iq-oq.workspace-closed', { workspaceId: id, reason }, undefined, tx);
    return { workspace: id, closedAt, revoked };
  }

  /** A qualification workspace provisioned from the caller's own workspace; anything else reads as not found. */
  async owned(actor: Actor, id: string, tx?: Db) {
    const scope = await this.c.store.requireScope(id).catch(() => undefined);
    const record = scope && (await this.c.store.get('workspace', id, scope, tx));
    requireValue(
      scope?.tenant === actor.tenant && record?.qualification?.parentWorkspace === actor.workspace,
      'Qualification workspace not found',
      404,
    );
    return { scope, record };
  }

  private person(users: Record<Person, string>, person: Person, password: string, scope: Scope, grant: Grant) {
    const name = `IQ/OQ synthetic ${person}`;
    const human = this.c.auth.newHuman({ id: users[person], name, role: roles[person], password }, scope);
    return person === 'admin' ? { ...human, adminAreas: grant.areas, roles: grant.roles } : human;
  }
}

type Grant = ReturnType<typeof grantFor>;

/** Never an area or duty the creator does not hold; what is left out is recorded as withheld. */
function grantFor(creator: Actor) {
  const areas = RUNNER_AREAS.filter(area => holdsArea(creator, area));
  const roles: Duty[] = canManagePrivacy(creator) ? ['privacy'] : [];
  const withheld = [...RUNNER_AREAS.filter(area => !areas.includes(area)), ...(roles.length ? [] : ['privacy'])];
  return { areas, roles, withheld };
}
