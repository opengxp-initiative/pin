import type { Db, RecordData, Scope, Store } from './store.ts';

/*
 * Membership in several workspaces of one tenant (docs/architecture/identity-sso.md, "Workspace membership").
 * The person is the user record that holds the sign-in identity (username and password, OIDC links, email, SCIM
 * provisioning) in its home workspace; its id is the person id. A membership in another workspace is a user record
 * there with id `<personId>@<workspace>`: its own role, duty roles, teams, budgets and Trail actor, and no
 * credentials of its own. A session is always bound to exactly one of these records.
 */

export const personIdOf = (user: RecordData): string => user.personId ?? user.id;
export const isLinkedMembership = (user: RecordData) => personIdOf(user) !== user.id;
// Usernames cannot contain '@' (see workspaces.ts), so a membership id never collides with a login.
export const membershipId = (personId: string, workspace: string) => `${personId}@${workspace}`;

/** The record holding the person's sign-in identity: the user itself, or the person in their home workspace. */
export async function personOf(store: Store, scope: Scope, user: RecordData, tx?: Db) {
  if (!isLinkedMembership(user)) return user;
  const home = await store.scopeFor(user.homeWorkspace);
  if (!home || home.tenant !== scope.tenant) return undefined;
  const person = await store.get('user', user.personId, home, tx);
  return person && !isLinkedMembership(person) && person.kind !== 'api' ? person : undefined;
}

/** A membership is usable only while the person behind it is active: deactivating the person ends every membership. */
export async function personActive(store: Store, scope: Scope, user: RecordData, tx?: Db) {
  if (!isLinkedMembership(user)) return Boolean(user.active);
  return Boolean((await personOf(store, scope, user, tx))?.active);
}

/**
 * Every user record of one person in one tenant, with its workspace name. The one identity lookup that crosses
 * workspaces: callers pass the authenticated person's own id and return only that person's memberships.
 */
export async function membershipsOf(store: Store, tenant: string, personId: string, tx: Db = store.pool) {
  const rows = (
    await tx.query(
      `SELECT r.workspace, w.data->>'name' AS name, r.data FROM records r
         JOIN records w ON w.kind='workspace' AND w.workspace=r.workspace AND w.id=r.workspace AND w.tenant=r.tenant
       WHERE r.kind='user' AND r.tenant=$1 AND (r.id=$2 OR r.data->>'personId'=$2)
       ORDER BY r.workspace`,
      [tenant, personId],
    )
  ).rows;
  return rows
    .map(r => ({
      workspace: r.workspace as string,
      name: (r.name ?? r.workspace) as string,
      user: r.data as RecordData,
    }))
    .filter(m => m.user.kind !== 'api' && personIdOf(m.user) === personId);
}
