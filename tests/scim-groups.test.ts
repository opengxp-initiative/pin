// SCIM Groups: the identity provider manages members and names; Pin sets what a group grants.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Sso } from './oidc-support.ts';
import { demoScope } from '../apps/server/src/store.ts';

let sso: Sso;
let admin: string;
let scim: string;
const scimType = 'application/scim+json';
const patchSchema = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';
const groupSchema = 'urn:ietf:params:scim:schemas:core:2.0:Group';

before(async () => {
  sso = await Sso.start();
  admin = await sso.service.login('admin');
  assert.equal((await sso.setProvider(admin)).status, 200);
  const created = await sso.admin(admin, 'POST', '/identity/scim-tokens', { name: 'entra', providerId: 'idp' });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  scim = created.body.token;
});
after(() => sso.close());

async function call(method: string, path: string, body?: unknown, token: string | null = scim) {
  const response = await sso.service.app.inject({
    method: method as any,
    url: '/scim/v2' + path,
    headers: { ...(token && { authorization: 'Bearer ' + token }), 'content-type': scimType },
    payload: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.statusCode, body: response.body ? response.json() : undefined };
}
const patch = (id: string, Operations: unknown[]) =>
  call('PATCH', `/Groups/${id}`, { schemas: [patchSchema], Operations });
const ref = (value: string) => ({ value });

async function scimUser(userName: string) {
  const made = await call('POST', '/Users', {
    schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
    userName,
    emails: [{ value: userName, primary: true }],
    active: true,
  });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  return made.body.id as string;
}

/** A Pin session for a provisioned user, as if they had signed in with the identity provider. */
async function sessionFor(userId: string) {
  const user = await sso.service.c.store.get('user', userId, demoScope);
  return (await sso.service.c.auth.startSession(user!, demoScope)).token;
}
const actorOf = async (token: string) => (await sso.service.request('GET', '/me', token)).body.actor;

// @req FR-02 M5-3
test('SCIM Groups lifecycle: create, filter, patch members and name, replace and delete', async () => {
  const dana = await scimUser('dana.groups@corp.example');
  const eli = await scimUser('eli.groups@corp.example');
  const created = await call('POST', '/Groups', {
    schemas: [groupSchema],
    displayName: 'QA Reviewers',
    externalId: 'grp-qa',
    members: [ref(dana), ref('employee'), ref('no-such-user')],
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.deepEqual(
    created.body.members.map((m: any) => m.value),
    [dana],
    'only users SCIM provisions',
  );
  assert.match(created.body.meta.location, /\/scim\/v2\/Groups\/group-/);
  const id = created.body.id;

  const found = await call('GET', '/Groups?filter=' + encodeURIComponent('displayName eq "qa reviewers"'));
  assert.equal(found.body.totalResults, 1);
  assert.equal(found.body.Resources[0].id, id);
  const lean = await call('GET', `/Groups/${id}?excludedAttributes=members`);
  assert.equal(lean.body.members, undefined);
  assert.equal((await call('POST', '/Groups', { schemas: [groupSchema], displayName: 'qa reviewers' })).status, 409);

  const added = await patch(id, [{ op: 'Add', path: 'members', value: [ref(eli)] }]);
  assert.deepEqual(
    added.body.members.map((m: any) => m.value),
    [dana, eli],
  );
  const removed = await patch(id, [
    { op: 'Remove', path: `members[value eq "${dana}"]` },
    { op: 'Replace', value: { displayName: 'QA Sign-off' } },
  ]);
  assert.equal(removed.body.displayName, 'QA Sign-off');
  assert.deepEqual(
    removed.body.members.map((m: any) => m.value),
    [eli],
  );
  const replaced = await call('PUT', `/Groups/${id}`, {
    schemas: [groupSchema],
    displayName: 'QA Sign-off',
    members: [ref(dana)],
  });
  assert.deepEqual(
    replaced.body.members.map((m: any) => m.value),
    [dana],
  );
  assert.equal(replaced.body.externalId, undefined, 'PUT replaces externalId too');

  const trail = (await sso.service.c.store.events('demo')).filter(e => e.data?.groupId === id);
  assert.deepEqual(
    trail.map(e => e.type),
    [
      'group.created',
      'group.members-changed',
      'group.changed',
      'group.members-changed',
      'group.changed',
      'group.members-changed',
    ],
  );
  assert.equal(trail[0].actorId, 'scim:entra');
  assert.ok(trail.every(e => !JSON.stringify(e.data).includes(scim)));

  assert.equal((await call('DELETE', `/Groups/${id}`)).status, 204);
  assert.equal((await call('GET', `/Groups/${id}`)).status, 404);
  assert.equal((await call('GET', '/Groups', undefined, null)).status, 401);
});

// @req FR-02 M5-3 FR-29
test('grants an administrator sets on a provisioned group follow its SCIM members', async () => {
  const fay = await scimUser('fay.groups@corp.example');
  const made = await call('POST', '/Groups', { schemas: [groupSchema], displayName: 'Model owners', members: [] });
  const id = made.body.id;
  const grants = { roles: ['qa'], adminAreas: ['models'] };
  const set = await sso.admin(admin, 'PUT', `/admin/groups/${id}`, { grants });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.equal(set.body.source, 'scim');

  const token = await sessionFor(fay);
  assert.deepEqual((await actorOf(token)).roles, []);
  assert.equal((await sso.service.request('POST', '/models', token, {})).status, 403);
  await patch(id, [{ op: 'add', path: 'members', value: [ref(fay)] }]);
  const actor = await actorOf(token);
  assert.deepEqual(actor.roles, ['qa']);
  assert.deepEqual(actor.adminAreas, ['models']);
  // The models area now passes the server's check; the empty proposal then fails validation instead.
  assert.equal((await sso.service.request('POST', '/models', token, {})).status, 400);
  await patch(id, [{ op: 'remove', path: 'members', value: [ref(fay)] }]);
  assert.deepEqual((await actorOf(token)).adminAreas, []);
  assert.equal((await sso.service.request('POST', '/models', token, {})).status, 403);
});

// @req FR-02 M5-3
test('provisioned groups refuse manual member, name and delete changes; manual groups stay invisible to SCIM', async () => {
  const made = await call('POST', '/Groups', { schemas: [groupSchema], displayName: 'From Entra' });
  const id = made.body.id;
  const add = await sso.admin(admin, 'POST', `/admin/groups/${id}/members`, { add: ['employee'] });
  assert.equal(add.status, 409);
  assert.equal((await sso.admin(admin, 'PUT', `/admin/groups/${id}`, { name: 'Renamed' })).status, 409);
  assert.equal((await sso.admin(admin, 'DELETE', `/admin/groups/${id}`)).status, 409);
  const listed = await sso.service.request('GET', `/admin/groups/${id}`, admin);
  assert.equal(listed.body.source, 'scim');

  const manual = await sso.admin(admin, 'POST', '/admin/groups', { name: 'Made in Pin' });
  assert.equal(manual.status, 200);
  assert.equal((await call('GET', `/Groups/${manual.body.id}`)).status, 404);
  const all = await call('GET', '/Groups');
  assert.ok(all.body.Resources.every((g: any) => g.id !== manual.body.id));
  const types = await call('GET', '/ResourceTypes', undefined, null);
  assert.deepEqual(
    types.body.Resources.map((r: any) => r.id),
    ['User', 'Group'],
  );
});
