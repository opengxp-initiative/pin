import { z } from 'zod';
import { adminReader, adminWriter } from './admin-guard.ts';
import type { Context } from './context.ts';
import { revokeUserAccess } from './identity-revoke.ts';
import { isLinkedMembership, membershipId, membershipsOf, personIdOf } from './memberships.ts';
import { deliverSession } from './session-cookie.ts';
import { requireValue, type Actor, type Db, type RecordData } from './store.ts';
import { WorkspaceSwitch } from './workspace-switch.ts';

const switchBody = z.object({ workspace: z.string().min(1).max(60) }).strict();
const addShape = {
  username: z.string().trim().toLowerCase().min(1).max(100),
  role: z.enum(['employee', 'reviewer', 'admin']),
};

/**
 * Workspace membership: the caller's own memberships, switching the session between them, and an administrator
 * adding or removing members of their own workspace. No route takes a workspace to administer: an administrator
 * only ever changes the workspace their session is bound to.
 */
export function membershipRoutes(c: Context) {
  const { app, auth } = c;

  app.get('/api/v1/me/workspaces', async req => myWorkspaces(c, await auth.actor(req)));

  app.post('/api/v1/auth/switch-workspace', async (req, reply) => {
    const actor = await auth.actor(req);
    const { workspace } = switchBody.parse(c.body(req));
    return deliverSession(req, reply, await new WorkspaceSwitch(c).run(actor, workspace));
  });

  app.get('/api/v1/admin/members', async req => {
    const actor = await adminReader(c, req, 'people');
    return (await c.store.list('user', actor)).filter(u => u.kind !== 'api').map(u => memberView(actor, u));
  });

  app.post('/api/v1/admin/members', async req => {
    const { actor, body } = await adminWriter(c, req, addShape, 'people');
    return c.store.exclusive(tx => addMember(c, actor, body, tx));
  });

  app.delete('/api/v1/admin/members/:userId', async req => {
    const { actor, body } = await adminWriter(c, req, {}, 'people');
    return c.store.exclusive(tx => removeMember(c, actor, c.params(req).userId, body.reason, tx));
  });
}

/** Only the caller's own active memberships, for a person signed in; app and device credentials see none. */
async function myWorkspaces(c: Context, actor: Actor) {
  requireValue(actor.credentialKind === 'session', 'Human session required', 403);
  const memberships = await membershipsOf(c.store, actor.tenant, personIdOf(actor));
  return {
    current: actor.workspace,
    workspaces: memberships
      .filter(m => m.user.active)
      .map(m => ({
        id: m.workspace,
        name: m.name,
        role: m.user.role,
        roles: m.user.roles ?? [],
        current: m.workspace === actor.workspace,
      })),
  };
}

/** Adds a person of the same tenant, named by their username, to the administrator's own workspace. */
async function addMember(c: Context, actor: Actor, body: { username: string; role: string; reason: string }, tx: Db) {
  // An area holder never creates more authority than a full administrator's: every area comes with that role.
  requireValue(body.role !== 'admin' || actor.role === 'admin', 'Only a full administrator adds an administrator', 403);
  const found = await c.store.locate('user', body.username, tx);
  const person = found?.data;
  requireValue(
    found && found.scope.tenant === actor.tenant && person!.kind !== 'api' && !isLinkedMembership(person!),
    'No person with this username in your organization',
    404,
  );
  requireValue(person!.active, 'This person is deactivated', 409);
  requireValue(found.scope.workspace !== actor.workspace, 'This person already belongs to this workspace', 409);
  const id = membershipId(person!.id, actor.workspace);
  const previous = await c.store.get('user', id, actor, tx);
  requireValue(!previous?.active, 'This person is already a member', 409);
  const member = {
    id,
    name: person!.name,
    role: body.role,
    roles: [],
    workspace: actor.workspace,
    active: true,
    scopes: c.auth.scopesFor(body.role),
    personId: person!.id,
    homeWorkspace: found.scope.workspace,
    addedBy: actor.id,
    addedAt: new Date().toISOString(),
  };
  await c.store.put('user', member, actor, tx);
  const details = { userId: id, personId: person!.id, role: body.role, rejoined: Boolean(previous) };
  await c.store.event(actor, 'membership.added', { ...details, reason: body.reason }, undefined, tx);
  return memberView(actor, member);
}

/** Ends one membership in this workspace: its sessions, delegations and grants end and its schedules pause. */
async function removeMember(c: Context, actor: Actor, userId: string, reason: string, tx: Db) {
  const user = await c.store.get('user', userId, actor, tx);
  requireValue(user && user.kind !== 'api', 'Member not found', 404);
  requireValue(
    isLinkedMembership(user),
    "This is the person's home account; deactivate it through your identity provider",
    409,
  );
  requireValue(user.active, 'This membership has already ended', 409);
  if (user.role === 'admin') await requireAnotherAdmin(c, actor, userId, tx);
  const revoked = await revokeUserAccess(c, actor, userId, 'membership-removed', tx);
  const removed = { ...user, active: false, removedBy: actor.id, removedAt: new Date().toISOString() };
  await c.store.put('user', removed, actor, tx);
  await c.store.event(actor, 'membership.removed', { userId, personId: user.personId, revoked, reason }, undefined, tx);
  return memberView(actor, removed);
}

export async function requireAnotherAdmin(c: Context, actor: Actor, userId: string, tx: Db) {
  const admins = (await c.store.list('user', actor, tx)).filter(
    u => u.id !== userId && u.kind !== 'api' && u.active && u.role === 'admin',
  );
  requireValue(admins.length > 0, 'Keep at least one other active administrator in this workspace', 409);
}

/** What an administrator of this workspace sees: this workspace's record only, never the person's other memberships. */
function memberView(actor: Actor, user: RecordData) {
  const linked = isLinkedMembership(user);
  return {
    id: user.id,
    name: user.name,
    role: user.role,
    roles: user.roles ?? [],
    active: Boolean(user.active),
    personId: personIdOf(user),
    home: !linked,
    homeWorkspace: linked ? user.homeWorkspace : actor.workspace,
    addedAt: user.addedAt ?? null,
    removedAt: user.removedAt ?? null,
  };
}
