import type { EventType } from '@pin/core/events';
import { randomBytes } from 'node:crypto';
import type { Context } from './context.ts';
import { revokeUserAccess, suspendMemberships } from './identity-revoke.ts';
import { readIdentitySettings } from './identity-settings.ts';
import type { ScimClient } from './scim-tokens.ts';
import {
  ScimError,
  applyPatch,
  fieldsFromResource,
  fieldsOf,
  heldOutsideScim,
  parseFilter,
  type ScimFields,
} from './scim-model.ts';
import type { Db, RecordData } from './store.ts';
import { emailKey, normalizeEmail } from './email-address.ts';

const maxPage = 200;

/**
 * SCIM Users against Pin's user records. A client sees only users SCIM provisioned or adopted in its own
 * workspace; deleting one deactivates it and keeps its records. Every change is a Trail event by `scim:<client>`.
 */
export class ScimUsers {
  constructor(private c: Context) {}

  async list(client: ScimClient, query: RecordData) {
    const filter = parseFilter(query.filter);
    const startIndex = Math.max(1, Number(query.startIndex) || 1);
    const count = Math.min(maxPage, Math.max(0, Number(query.count ?? maxPage) || 0));
    const matches = (await this.managed(client)).filter(
      u => !filter || (u[filter.attribute] ?? '').toLowerCase() === filter.value.toLowerCase(),
    );
    return { users: matches.slice(startIndex - 1, startIndex - 1 + count), total: matches.length, startIndex };
  }

  async get(client: ScimClient, id: string, tx?: Db) {
    const user = await this.c.store.get('user', id, client, tx);
    if (!user?.scimManaged || user.scimDeleted) throw new ScimError(404, 'User not found');
    return user;
  }

  /** Creates a user, or adopts the one existing Pin account with the same email (Pin's linking rule). */
  async create(client: ScimClient, body: RecordData) {
    const fields = fieldsFromResource(body);
    return this.c.store.exclusive(async tx => {
      const users = await this.c.store.list('user', client, tx);
      const email = emailOfFields(fields);
      const local = email ? users.filter(u => u.kind !== 'api' && !u.scimManaged && emailKey(u.email) === email) : [];
      if (local.length > 1) throw new ScimError(409, 'More than one Pin account uses this email', 'uniqueness');
      requireFree(users, fields, local[0]?.id);
      if (local[0]) return this.adopt(client, local[0], fields, tx);
      const user = {
        id: 'scim-' + randomBytes(8).toString('hex'),
        role: 'employee',
        roles: [],
        workspace: client.workspace,
        scopes: this.c.auth.scopesFor('employee'),
        identities: [],
        provisionedBy: client.id,
        scimOrigin: 'created',
        scimManaged: true,
        scimProviderId: client.providerId,
        scimCreatedAt: new Date().toISOString(),
        ...asPinFields(fields),
      };
      await this.write(client, user, 'scim.user-created', { ...summary(user) }, tx);
      return user;
    });
  }

  async replace(client: ScimClient, id: string, body: RecordData) {
    return this.change(client, id, current => fieldsFromResource(body, current));
  }

  async patch(client: ScimClient, id: string, body: RecordData) {
    return this.change(client, id, current => applyPatch(current, body));
  }

  /** SCIM DELETE: Pin never deletes a person's records, so the user is deactivated and hidden from SCIM. */
  async remove(client: ScimClient, id: string) {
    await this.c.store.exclusive(async tx => {
      const user = await this.get(client, id, tx);
      await this.requireScimMay(client, user, tx);
      const revoked = await this.revokePerson(client, user, tx);
      const removed = { ...user, active: false, scimDeleted: true, scimUpdatedAt: new Date().toISOString() };
      await this.write(client, removed, 'scim.user-deleted', { ...summary(removed), revoked }, tx);
    });
  }

  private async change(client: ScimClient, id: string, next: (current: ScimFields) => ScimFields) {
    return this.c.store.exclusive(async tx => {
      const user = await this.get(client, id, tx);
      await this.requireScimMay(client, user, tx);
      const before = fieldsOf(user);
      const after = next(before);
      requireFree(await this.c.store.list('user', client, tx), after, user.id);
      const changed = (Object.keys(after) as (keyof ScimFields)[]).filter(k => after[k] !== before[k]);
      if (!changed.length) return user;
      const updated = { ...user, ...asPinFields(after), scimUpdatedAt: new Date().toISOString() };
      if (before.active && !after.active) return this.deactivate(client, updated, changed, tx);
      const type = !before.active && after.active ? 'scim.user-reactivated' : 'scim.user-updated';
      await this.write(client, updated, type, { ...summary(updated), changed }, tx);
      return updated;
    });
  }

  /** Deactivation ends sessions, desktop credentials, delegations and step-up tickets at once, and pauses schedules. */
  private async deactivate(client: ScimClient, user: RecordData, changed: string[], tx: Db) {
    const revoked = await this.revokePerson(client, user, tx);
    await this.write(client, user, 'scim.user-deactivated', { ...summary(user), changed, revoked }, tx);
    return user;
  }

  /**
   * A SCIM user is always a person in its home workspace, so deactivating it is the tenant-level leaver: the
   * person's memberships in other workspaces are suspended too, each recorded in its own Trail.
   */
  private async revokePerson(client: ScimClient, user: RecordData, tx: Db) {
    const revoked = await revokeUserAccess(this.c, client, user.id, 'deprovisioned', tx);
    const by = `scim:${client.clientName}@${client.workspace}`;
    return { ...revoked, membershipsSuspended: await suspendMemberships(this.c, client.tenant, user.id, by, tx) };
  }

  private async adopt(client: ScimClient, existing: RecordData, fields: ScimFields, tx: Db) {
    await this.requireScimMay(client, existing, tx);
    const now = new Date().toISOString();
    const adopted = {
      ...existing,
      ...asPinFields(fields),
      scimOrigin: 'adopted',
      scimManaged: true,
      scimProviderId: client.providerId,
      scimCreatedAt: now,
      scimUpdatedAt: now,
    };
    if (existing.active && !fields.active) return this.deactivate(client, adopted, ['active'], tx);
    await this.write(client, adopted, 'scim.user-adopted', summary(adopted), tx);
    return adopted;
  }

  /**
   * The local break-glass administrator is the way back in when the IdP fails, and administrators and duty holders
   * created outside SCIM are Pin's to manage: SCIM can neither adopt nor change them.
   */
  private async requireScimMay(client: ScimClient, user: RecordData, tx: Db) {
    const settings = await readIdentitySettings(this.c.store, client, tx);
    if (settings.breakGlassAdminId === user.id)
      throw new ScimError(409, 'The break-glass administrator is not managed by SCIM', 'mutability');
    if (heldOutsideScim(user))
      throw new ScimError(
        409,
        'This account holds an administrator or duty role and was not created by SCIM; an administrator manages it in Pin',
        'mutability',
      );
  }

  private async write(
    client: ScimClient,
    user: RecordData,
    type: Extract<EventType, `scim.${string}`>,
    details: RecordData,
    tx: Db,
  ) {
    user.scimUpdatedAt ??= user.scimCreatedAt;
    await this.c.store.put('user', user, client, tx);
    await this.c.store.event(client, type, { ...details, client: client.clientName }, undefined, tx);
  }

  private async managed(client: ScimClient) {
    return (await this.c.store.list('user', client)).filter(u => u.scimManaged && !u.scimDeleted);
  }
}

/**
 * userName is unique among SCIM users. An email belongs to one Pin account in the workspace, however it was made
 * (SCIM, invitation, administrator) and however it is written (case, Unicode compatibility forms).
 */
function requireFree(users: RecordData[], f: ScimFields, selfId?: string) {
  const others = users.filter(u => u.id !== selfId && !u.scimDeleted && u.kind !== 'api');
  if (others.some(u => u.scimManaged && u.userName?.toLowerCase() === f.userName.toLowerCase()))
    throw new ScimError(409, 'userName is already in use', 'uniqueness');
  const email = emailOfFields(f);
  if (email && others.some(u => emailKey(u.email) === email))
    throw new ScimError(409, 'Another account already uses this email', 'uniqueness');
}

/** The address a user gets from these fields: the email, else a userName that is an address. */
const emailOfFields = (f: ScimFields) => f.email ?? (f.userName.includes('@') ? normalizeEmail(f.userName) : null);

function asPinFields(f: ScimFields) {
  const formatted = [f.givenName, f.familyName].filter(Boolean).join(' ');
  return {
    userName: f.userName,
    externalId: f.externalId,
    givenName: f.givenName,
    familyName: f.familyName,
    name: f.displayName || formatted || f.userName,
    email: emailOfFields(f),
    active: f.active,
  };
}

const summary = (u: RecordData) => ({
  userId: u.id,
  userName: u.userName,
  externalId: u.externalId ?? null,
  active: Boolean(u.active),
});
