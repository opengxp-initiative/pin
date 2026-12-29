import { adminWriter } from './admin-guard.ts';
import type { Context } from './context.ts';
import { readIdentitySettings } from './identity-settings.ts';
import { revokeUserAccess, suspendMemberships } from './identity-revoke.ts';
import { isLinkedMembership } from './memberships.ts';
import { requireAnotherAdmin } from './membership-routes.ts';
import { heldOutsideScim } from './scim-model.ts';
import { requireValue, type Actor, type Db, type RecordData } from './store.ts';

/**
 * An administrator deactivates or reactivates a person whose account lives in this workspace, for workspaces that
 * do not provision through SCIM (SR-14). Deactivation is the same leaver as SCIM's: every credential, delegation,
 * grant and pending confirmation ends, schedules pause, and memberships in other workspaces are suspended, in one
 * transaction. `user.deactivated` and `user.reactivated` carry `userId`, so the audit-trail review dates them like
 * SCIM leavers. Reactivation restores sign-in and the memberships, never the revoked credentials.
 */
export function personAdminRoutes(c: Context) {
  c.app.post('/api/v1/admin/members/:userId/deactivate', async req => {
    const { actor, body } = await adminWriter(c, req, {}, 'people');
    return c.store.exclusive(tx => deactivate(c, actor, c.params(req).userId, body.reason, tx));
  });
  c.app.post('/api/v1/admin/members/:userId/reactivate', async req => {
    const { actor, body } = await adminWriter(c, req, {}, 'people');
    return c.store.exclusive(tx => reactivate(c, actor, c.params(req).userId, body.reason, tx));
  });
}

export async function deactivate(c: Context, actor: Actor, userId: string, reason: string, tx: Db) {
  const user = await homePerson(c, actor, userId, tx);
  requireValue(user.active, 'This person is already deactivated', 409);
  requireValue(userId !== actor.id, 'You cannot deactivate your own account', 409);
  const settings = await readIdentitySettings(c.store, actor, tx);
  requireValue(settings.breakGlassAdminId !== userId, 'The break-glass administrator cannot be deactivated', 409);
  if (user.role === 'admin') await requireAnotherAdmin(c, actor, userId, tx);
  const revoked = await revokeUserAccess(c, actor, userId, 'deactivated-by-admin', tx);
  const membershipsSuspended = await suspendMemberships(c, actor.tenant, userId, actor.id, tx);
  const at = new Date().toISOString();
  await c.store.put('user', { ...user, active: false, deactivatedAt: at, deactivatedBy: actor.id }, actor, tx);
  const details = { userId, revoked, membershipsSuspended, reason };
  await c.store.event(actor, 'user.deactivated', details, undefined, tx);
  return { id: userId, active: false, revoked, membershipsSuspended };
}

export async function reactivate(c: Context, actor: Actor, userId: string, reason: string, tx: Db) {
  const user = await homePerson(c, actor, userId, tx);
  requireValue(!user.active, 'This person is already active', 409);
  const { deactivatedAt: _at, deactivatedBy: _by, ...rest } = user;
  await c.store.put('user', { ...rest, active: true }, actor, tx);
  await c.store.event(actor, 'user.reactivated', { userId, reason }, undefined, tx);
  return { id: userId, active: true };
}

/**
 * A person whose account lives here and whom SCIM does not manage, or may not touch (an administrator or duty holder
 * created outside SCIM). Memberships from other workspaces are ended with Remove instead.
 */
async function homePerson(c: Context, actor: Actor, userId: string, tx: Db): Promise<RecordData> {
  const user = await c.store.get('user', userId, actor, tx);
  requireValue(user && user.kind !== 'api' && user.workspace === actor.workspace, 'Member not found', 404);
  requireValue(!isLinkedMembership(user), 'This person was added from another workspace; remove the membership', 409);
  requireValue(
    !user.scimManaged || heldOutsideScim(user),
    'Your identity provider manages this account through SCIM; change it there',
    409,
  );
  return user;
}
