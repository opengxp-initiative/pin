import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Sso } from './oidc-support.ts';
import { Memberships } from './membership-support.ts';
import { demoScope } from '../apps/server/src/store.ts';

let sso: Sso;
let w: Memberships;
let scimA: string;
let scimB: string;
const scimType = 'application/scim+json';

before(async () => {
  sso = await Sso.start();
  w = await Memberships.start(sso.service);
  assert.equal((await sso.setProvider(w.adminA)).status, 200);
  scimA = (await sso.admin(w.adminA, 'POST', '/identity/scim-tokens', { name: 'entra-a', providerId: 'idp' })).body
    .token;
  const b = await w.call('POST', '/identity/scim-tokens', w.adminB, {
    name: 'entra-b',
    reason: 'Synthetic SCIM client for beta',
    password: w.betaPassword,
  });
  assert.equal(b.status, 200, JSON.stringify(b.body));
  scimB = b.body.token;
});
after(() => sso.close());

const alive = async (token: string) => (await w.call('GET', '/me', token)).status === 200;
async function scim(method: string, path: string, token: string, body?: unknown) {
  const r = await sso.service.app.inject({
    method: method as any,
    url: '/scim/v2' + path,
    headers: { authorization: 'Bearer ' + token, 'content-type': scimType },
    payload: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.statusCode, body: r.body ? r.json() : undefined };
}
const scimUser = (userName: string) => ({
  schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
  userName,
  emails: [{ value: userName, type: 'work', primary: true }],
  active: true,
});
const deactivate = (id: string, token: string) =>
  scim('PATCH', `/Users/${id}`, token, {
    schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
    Operations: [{ op: 'replace', path: 'active', value: false }],
  });
/** A session for a person who has no password, as an SSO sign-in would open it. */
async function sessionFor(userId: string) {
  const user = (await sso.service.c.store.get('user', userId, demoScope))!;
  return (await sso.service.c.auth.startSession(user, demoScope)).token;
}

// @req FR-29 FR-02
test('removing a membership ends its sessions and pauses its schedules in that workspace only', async () => {
  const inA = await w.service.login('alice');
  const inB = (await w.switchTo(await w.service.login('alice'), 'beta')).body.token;
  const scheduleB = await w.activeSchedule('alice@beta', w.betaScope);
  const scheduleA = await w.activeSchedule('alice', demoScope);
  const body = { reason: 'Left the beta project', password: w.betaPassword };

  assert.equal(
    (await w.call('DELETE', '/admin/members/alice@beta', await w.service.login('reviewer'), body)).status,
    403,
  );
  assert.equal(
    (await w.call('DELETE', '/admin/members/alice@beta', w.adminA, { ...body, password: w.password })).status,
    404,
  );
  assert.equal((await w.call('DELETE', '/admin/members/beta-admin', w.adminB, body)).status, 409, 'home account');
  assert.equal((await w.call('DELETE', '/admin/members/alice@beta', w.adminB, { ...body, password: 'x' })).status, 401);
  const removed = await w.call('DELETE', '/admin/members/alice@beta', w.adminB, body);
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(removed.body.active, false);

  assert.equal(await alive(inB), false, 'the beta session is revoked');
  assert.equal(await alive(inA), true, 'the demo session is untouched');
  assert.equal((await w.service.c.store.get('schedule', scheduleB, w.betaScope))?.status, 'paused');
  assert.equal((await w.service.c.store.get('schedule', scheduleB, w.betaScope))?.pauseReason, 'owner-left');
  assert.equal((await w.service.c.store.get('schedule', scheduleA, demoScope))?.status, 'active');
  const [event] = await w.events('beta', 'membership.removed');
  assert.deepEqual([event.actorId, event.data.userId, event.data.reason], ['beta-admin', 'alice@beta', body.reason]);
  assert.ok(event.data.revoked.credentials >= 1);
  assert.equal(event.data.revoked.schedulesPaused, 1);

  assert.deepEqual(
    (await w.call('GET', '/me/workspaces', inA)).body.workspaces.map((m: any) => m.id),
    ['demo'],
  );
  assert.equal((await w.switchTo(inA, 'beta')).status, 403);
  assert.equal((await w.call('DELETE', '/admin/members/alice@beta', w.adminB, body)).status, 409, 'already ended');

  const again = await w.addToBeta('alice', 'employee');
  assert.equal(again.status, 200);
  assert.equal((await w.events('beta', 'membership.added')).at(-1)!.data.rejoined, true);
  assert.equal(await alive(inB), false, 'rejoining never revives revoked credentials');
  assert.equal((await w.switchTo(inA, 'beta')).body.actor.role, 'employee');
});

// @req FR-29 FR-02
test('SCIM deactivation of the person at home suspends every membership; reactivation restores them', async () => {
  const created = await scim('POST', '/Users', scimA, scimUser('carol@corp.example'));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const carol = created.body.id as string;
  assert.equal((await w.addToBeta(carol)).status, 200);
  const inB = (await w.switchTo(await sessionFor(carol), 'beta')).body.token;
  const scheduleB = await w.activeSchedule(`${carol}@beta`, w.betaScope);
  assert.equal(await alive(inB), true);

  // Beta's SCIM client sees only beta's own provisioned users: never the membership or the person.
  assert.equal((await scim('GET', `/Users/${carol}@beta`, scimB)).status, 404);
  assert.equal((await deactivate(`${carol}@beta`, scimB)).status, 404);
  assert.equal((await deactivate(carol, scimB)).status, 404);
  assert.equal(await alive(inB), true);

  assert.equal((await deactivate(carol, scimA)).status, 200);
  assert.equal(await alive(inB), false, 'the leaver loses beta too');
  assert.equal((await w.service.c.store.get('schedule', scheduleB, w.betaScope))?.status, 'paused');
  const [suspended] = await w.events('beta', 'membership.suspended');
  assert.equal(suspended.actorId, 'scim:entra-a@demo');
  assert.equal(suspended.data.userId, `${carol}@beta`);
  const deactivated = (await w.events('demo', 'scim.user-deactivated')).at(-1)!;
  assert.equal(deactivated.data.revoked.membershipsSuspended, 1);
  // The membership record stays; the person behind it is what is switched off.
  assert.equal((await w.service.c.store.get('user', `${carol}@beta`, w.betaScope))?.active, true);

  await scim('PATCH', `/Users/${carol}`, scimA, {
    schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
    Operations: [{ op: 'replace', path: 'active', value: true }],
  });
  const back = await w.switchTo(await sessionFor(carol), 'beta');
  assert.equal(back.status, 200, 'reactivation restores the memberships, not the old sessions');
  assert.equal(await alive(inB), false);
});

// @req FR-29 FR-02
test('a separate SCIM account in beta is a different person: deactivating it leaves demo and the membership alone', async () => {
  const created = await scim('POST', '/Users', scimA, scimUser('dana@corp.example'));
  const dana = created.body.id as string;
  assert.equal((await w.addToBeta(dana)).status, 200);
  const inA = await sessionFor(dana);
  const inB = (await w.switchTo(await sessionFor(dana), 'beta')).body.token;
  const twin = await scim('POST', '/Users', scimB, scimUser('dana@corp.example'));
  assert.equal(twin.status, 201, 'beta provisions its own record; nothing is linked across workspaces');
  assert.equal((await deactivate(twin.body.id, scimB)).status, 200);
  assert.equal(await alive(inA), true);
  assert.equal(await alive(inB), true);
  assert.equal((await w.events('demo', 'membership.suspended')).length, 0);
});

// @req FR-29 FR-02
test('an IdP sign-in keeps its origin across a switch: back-channel logout and SSO-only workspaces', async () => {
  await sso.admin(w.adminA, 'PUT', '/identity/users/employee/email', { email: 'employee@corp.example' });
  assert.equal((await w.addToBeta('employee', 'employee')).status, 200);
  const login = await sso.login({ sub: 'emp-1', email: 'employee@corp.example', extra: { sid: 'sid-m1' } });
  assert.equal(login.status, 200, JSON.stringify(login.body));

  // Beta is SSO-only and trusts the same issuer, so the IdP session may enter; a password session may not.
  const store = w.service.c.store;
  const idp = (await store.get('idp', 'idp', demoScope))!;
  await store.put('idp', idp, w.betaScope);
  const ssoOnly = {
    id: 'identity',
    version: 1,
    allowPassword: false,
    breakGlassAdminId: 'beta-admin',
    stepUpRequireMfa: false,
  };
  await store.put('identity-settings', ssoOnly, w.betaScope);
  assert.equal((await w.switchTo(await w.service.login('employee'), 'beta')).status, 403);
  const switched = await w.switchTo(login.body.token, 'beta');
  assert.equal(switched.status, 200, JSON.stringify(switched.body));
  const inB = switched.body.token as string;
  assert.equal((await w.credential(inB))!.data.sid, 'sid-m1');

  await store.put('idp', { ...idp, issuer: 'https://other-issuer.example' }, w.betaScope);
  const back = await w.switchTo(inB, 'demo');
  assert.equal(back.status, 200, 'demo allows password and OIDC sign-in');
  assert.equal((await w.switchTo(back.body.token, 'beta')).status, 403, 'beta no longer trusts this issuer');
  await store.put('idp', idp, w.betaScope);
  const inB2 = (await w.switchTo(back.body.token, 'beta')).body.token as string;

  const token = await sso.idp.logoutToken('/oidc', { sid: 'sid-m1', sub: 'emp-1' });
  const logout = await sso.service.app.inject({
    method: 'POST',
    url: '/api/v1/auth/oidc/backchannel-logout/demo/idp',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({ logout_token: token }).toString(),
  });
  assert.equal(logout.statusCode, 200);
  assert.equal(await alive(inB2), false, 'the switched session ends with its IdP sign-in');
  const ended = (await w.events('beta', 'auth.session-ended')).at(-1)!;
  assert.deepEqual([ended.actorId, ended.data.reason], ['employee@beta', 'idp-logout']);
  await store.put('identity-settings', { ...ssoOnly, version: 2, allowPassword: true }, w.betaScope);
});
