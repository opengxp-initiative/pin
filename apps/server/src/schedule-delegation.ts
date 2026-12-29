import type { Context } from './context.ts';
import type { Db, RecordData, Scope } from './store.ts';
import { credentialId, delegationId } from './schedule-model.ts';

/** A schedule acts with these scopes only, whatever the owner holds. No gates, policy, commands, keys or devices. */
export const delegatedScopes = ['runs:read', 'runs:write'];

/**
 * Grants the owner's revocable, scoped delegation for one approved schedule revision. The matching credential
 * record is what run dispatch re-checks (Auth.authorize), so revoking either one stops the next dispatch.
 */
export async function grantDelegation(c: Context, scope: Scope, head: RecordData, revision: RecordData, tx: Db) {
  const expiresAt = Date.now() + revision.delegationDays * 86_400_000;
  const id = delegationId(head.id);
  await c.store.put(
    'delegation',
    {
      id,
      kind: 'schedule',
      actorId: revision.proposedBy,
      scheduleId: head.id,
      agentId: revision.agentId,
      scheduleVersion: revision.version,
      workspace: scope.workspace,
      scopes: delegatedScopes,
      purpose: `Scheduled runs of agent ${revision.agentId}`,
      expiresAt,
      revoked: false,
    },
    scope,
    tx,
  );
  await c.store.put(
    'credential',
    {
      id: credentialId(head.id),
      actorId: revision.proposedBy,
      kind: 'schedule',
      scopes: delegatedScopes,
      delegationId: id,
      expiresAt,
    },
    scope,
    tx,
  );
  return { id, expiresAt };
}

export async function revokeDelegation(c: Context, scope: Scope, scheduleId: string, tx: Db) {
  for (const [kind, id] of [
    ['delegation', delegationId(scheduleId)],
    ['credential', credentialId(scheduleId)],
  ]) {
    const record = await c.store.get(kind, id, scope, tx);
    if (record && !record.revoked) await c.store.put(kind, { ...record, revoked: true }, scope, tx);
  }
}

/**
 * The actor a firing runs as: the owner's current membership, intersected with the delegation.
 * Returns a reason instead when the owner or the delegation no longer allows it.
 */
export async function ownerActor(c: Context, scope: Scope, head: RecordData, now: number) {
  const owner = await c.store.get('user', head.ownerId, scope);
  if (!owner?.active || owner.workspace !== scope.workspace) return { reason: 'owner-left' as const };
  const delegation = await c.store.get('delegation', delegationId(head.id), scope);
  const credential = await c.store.get('credential', credentialId(head.id), scope);
  const valid = (record?: RecordData) => record && !record.revoked && record.expiresAt > now;
  if (!valid(delegation) || !valid(credential) || delegation!.actorId !== owner.id)
    return { reason: 'delegation' as const };
  const scopes = owner.scopes.filter((s: string) => delegation!.scopes.includes(s));
  if (!scopes.includes('runs:write')) return { reason: 'delegation' as const };
  const actor = {
    ...c.auth.publicActor(owner),
    tenant: scope.tenant,
    scopes,
    credentialKind: 'schedule',
    delegationId: delegation!.id,
    credentialId: credential!.id,
  };
  return { actor };
}
