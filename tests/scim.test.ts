import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Sso } from './oidc-support.ts';
import { demoScope, digest, type Scope } from '../apps/server/src/store.ts';
import { grantDelegation } from '../apps/server/src/schedule-delegation.ts';
import { revisionId } from '../apps/server/src/schedule-model.ts';

let sso: Sso;
let admin: string;
let scim: string;
const otherScope: Scope = { workspace: 'scim-other', tenant: 'scim-other-org' };
const scimType = 'application/scim+json';

before(async () => {
  sso = await Sso.start();
  admin = await sso.service.login('admin');
  assert.equal((await sso.setProvider(admin)).status, 200);
  const created = await sso.admin(admin, 'POST', '/identity/scim-tokens', { name: 'entra', providerId: 'idp' });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  scim = created.body.token;
});
after(() => sso.close());

async function call(method: string, path: string, token: string | undefined, body?: unknown) {
  const response = await sso.service.app.inject({
    method: method as any,
    url: '/scim/v2' + path,
    headers: { ...(token && { authorization: 'Bearer ' + token }), 'content-type': scimType },
    payload: body === undefined ? undefined : JSON.stringify(body),
  });
  return {
    status: response.statusCode,
    type: String(response.headers['content-type'] ?? ''),
    body: response.body ? response.json() : undefined,
  };
}
const patch = (id: string, operations: unknown[], token = scim) =>
  call('PATCH', `/Users/${id}`, token, {
    schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
    Operations: operations,
  });
const newUser = (userName: string, extra: Record<string, unknown> = {}) => ({
  schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
  userName,
  name: { givenName: 'Synthetic', familyName: 'Person' },
  emails: [{ value: userName, type: 'work', primary: true }],
  active: true,
  // Default Entra mappings send attributes Pin does not keep; they must not fail provisioning.
  title: 'QA Specialist',
  'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User': { department: 'QA' },
  ...extra,
});
const events = async (type: string, scope = demoScope) =>
  (await sso.service.c.store.events(scope.workspace)).filter(e => e.type === type);

// @req FR-02 INV-08 M5-1
test('SCIM tokens: admin only, with reason and fresh authentication, shown once and stored as a digest', async () => {
  const employee = await sso.service.login('employee');
  const denied = await sso.admin(employee, 'POST', '/identity/scim-tokens', { name: 'okta' });
  assert.equal(denied.status, 403);
  const noReason = await sso.service.request('POST', '/identity/scim-tokens', admin, {
    name: 'okta',
    password: sso.password,
  });
  assert.equal(noReason.status, 400);
  const wrongPassword = await sso.admin(admin, 'POST', '/identity/scim-tokens', { name: 'okta', password: 'nope' });
  assert.equal(wrongPassword.status, 401);
  const listed = await sso.service.request('GET', '/identity/scim-tokens', admin);
  assert.equal(listed.status, 200);
  assert.ok(listed.body.every((t: any) => !('token' in t)));
  assert.ok(!JSON.stringify(listed.body).includes(scim));
  const stored = await sso.service.c.store.locate('scim-token', digest(scim));
  assert.ok(stored && !JSON.stringify(stored.data).includes(scim));
  const trail = await events('scim.token-created');
  assert.equal(trail[0].data.reason, 'Synthetic identity setup');
});

// @req FR-02 INV-01
test('a SCIM token opens only /scim/v2, and a Pin session or API key never opens SCIM', async () => {
  assert.equal((await sso.service.request('GET', '/me', scim)).status, 401);
  assert.equal((await call('GET', '/Users', admin)).status, 401);
  const key = await sso.admin(admin, 'POST', '/api-keys', { name: 'app', scopes: ['runs:read'] });
  assert.equal((await call('GET', '/Users', key.body.token)).status, 401);
  const anonymous = await call('GET', '/Users', undefined);
  assert.equal(anonymous.status, 401);
  assert.match(anonymous.type, /application\/scim\+json/);
  assert.equal(anonymous.body.schemas[0], 'urn:ietf:params:scim:api:messages:2.0:Error');
});

// @req FR-02
test('discovery: ServiceProviderConfig, ResourceTypes and Schemas describe the supported subset', async () => {
  const config = await call('GET', '/ServiceProviderConfig', undefined);
  assert.equal(config.status, 200);
  assert.equal(config.body.patch.supported, true);
  assert.equal(config.body.bulk.supported, false);
  const types = await call('GET', '/ResourceTypes', undefined);
  assert.deepEqual(
    types.body.Resources.map((r: any) => r.id),
    ['User', 'Group'],
  );
  const schemas = await call('GET', '/Schemas', undefined);
  assert.ok(schemas.body.Resources[0].attributes.some((a: any) => a.name === 'userName'));
  assert.equal((await call('GET', '/Groups', undefined)).status, 401);
});

// @req FR-02 M4-3
test('create, filter, replace and reject duplicates; every change is a Trail event by scim:<client>', async () => {
  const created = await call('POST', '/Users', scim, newUser('dana@corp.example', { externalId: 'ext-dana' }));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.userName, 'dana@corp.example');
  assert.equal(created.body.active, true);
  assert.match(created.body.meta.location, /\/scim\/v2\/Users\//);
  const id = created.body.id;
  const found = await call('GET', '/Users?filter=' + encodeURIComponent('userName eq "DANA@corp.example"'), scim);
  assert.equal(found.body.totalResults, 1);
  assert.equal(found.body.Resources[0].id, id);
  const byExternal = await call('GET', '/Users?filter=' + encodeURIComponent('externalId eq "ext-dana"'), scim);
  assert.equal(byExternal.body.totalResults, 1);
  const bad = await call('GET', '/Users?filter=' + encodeURIComponent('title co "QA"'), scim);
  assert.equal(bad.status, 400);
  assert.equal(bad.body.scimType, 'invalidFilter');
  const duplicate = await call('POST', '/Users', scim, newUser('Dana@corp.example'));
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.body.scimType, 'uniqueness');
  const replaced = await call('PUT', `/Users/${id}`, scim, newUser('dana@corp.example', { displayName: 'Dana R.' }));
  assert.equal(replaced.status, 200);
  assert.equal(replaced.body.displayName, 'Dana R.');
  const user = await sso.service.c.store.get('user', id, demoScope);
  assert.equal(user?.role, 'employee');
  assert.equal(user?.password, undefined);
  const trail = await events('scim.user-created');
  assert.equal(trail.at(-1)!.actorId, 'scim:entra');
  assert.equal((await events('scim.user-updated')).at(-1)!.actorId, 'scim:entra');
});

// @req FR-02 FR-01
test('a provisioned user links at sign-in by externalId from the same provider', async () => {
  const created = await call('POST', '/Users', scim, newUser('erin@corp.example', { externalId: 'erin-sub' }));
  // The provider does not vouch for the email, so only the SCIM externalId can link this sign-in.
  const login = await sso.login({ sub: 'erin-sub', email: 'erin@corp.example', emailVerified: false });
  assert.equal(login.status, 200, JSON.stringify(login));
  assert.equal(login.body.actor.id, created.body.id);
});

// @req FR-02 M3-3
test('deactivation revokes sessions, devices, delegations and step-up tickets, pauses schedules, keeps records', async () => {
  const created = await call('POST', '/Users', scim, newUser('finn@corp.example', { externalId: 'finn-sub' }));
  const id = created.body.id;
  const login = await sso.login({ sub: 'finn-sub', email: 'finn@corp.example' });
  const session = login.body.token;
  assert.equal((await sso.service.request('GET', '/me', session)).status, 200);
  const device = await sso.service.request('POST', '/devices', session, { name: 'Synthetic Mac' });
  assert.equal(device.status, 200, JSON.stringify(device.body));
  const client = await sso.admin(admin, 'POST', '/api-keys', { name: 'helper', scopes: ['runs:read'] });
  const delegation = await sso.service.request('POST', '/delegations', session, {
    clientId: client.body.actor.id,
    scopes: ['runs:read'],
    purpose: 'Synthetic delegation',
  });
  assert.equal(delegation.status, 200, JSON.stringify(delegation.body));
  const stepUp = await sso.browse('/auth/step-up/start', { sub: 'finn-sub' }, { purpose: 'gate.decide:x:y' }, session);
  const ticket = await sso.redeem(stepUp);
  assert.ok(ticket.body.ticket, JSON.stringify(ticket.body));
  const scheduleId = await activeSchedule(id);

  // Entra sends capitalised ops and string booleans.
  const off = await patch(id, [{ op: 'Replace', path: 'active', value: 'False' }]);
  assert.equal(off.status, 200, JSON.stringify(off.body));
  assert.equal(off.body.active, false);

  assert.equal((await sso.service.request('GET', '/me', session)).status, 401);
  assert.equal((await sso.service.request('GET', `/devices/${device.body.id}`, device.body.token)).status, 401);
  assert.equal((await sso.service.request('GET', '/me', delegation.body.token)).status, 401);
  const spent = await sso.service.c.store.locate('fresh-ticket', digest(ticket.body.ticket));
  assert.equal(spent?.data.status, 'revoked');
  const head = await sso.service.c.store.get('schedule', scheduleId, demoScope);
  assert.equal(head?.status, 'paused');
  assert.equal(head?.pauseReason, 'owner-left');
  const trail = (await events('scim.user-deactivated')).at(-1)!;
  assert.equal(trail.actorId, 'scim:entra');
  assert.ok(trail.data.revoked.credentials >= 3, JSON.stringify(trail.data));
  assert.equal(trail.data.revoked.schedulesPaused, 1);
  assert.ok(await sso.service.c.store.get('user', id, demoScope), 'the user record stays');
  // The next sign-in is refused too.
  const again = await sso.login({ sub: 'finn-sub', email: 'finn@corp.example' });
  assert.match(again.landing.params.get('error') ?? '', /deactivated/);
  // Reactivation restores sign-in but not the revoked credentials.
  const on = await patch(id, [{ op: 'replace', value: { active: true } }]);
  assert.equal(on.body.active, true);
  assert.equal((await sso.service.request('GET', '/me', session)).status, 401);
  assert.equal((await sso.login({ sub: 'finn-sub', email: 'finn@corp.example' })).status, 200);
});

// @req FR-02 INV-13
test('DELETE deactivates and hides the user; its records stay', async () => {
  const created = await call('POST', '/Users', scim, newUser('gail@corp.example', { externalId: 'gail-sub' }));
  const login = await sso.login({ sub: 'gail-sub', email: 'gail@corp.example' });
  const removed = await call('DELETE', `/Users/${created.body.id}`, scim);
  assert.equal(removed.status, 204);
  assert.equal((await call('GET', `/Users/${created.body.id}`, scim)).status, 404);
  assert.equal((await sso.service.request('GET', '/me', login.body.token)).status, 401);
  const kept = await sso.service.c.store.get('user', created.body.id, demoScope);
  assert.equal(kept?.active, false);
  assert.equal((await events('scim.user-deleted')).at(-1)!.actorId, 'scim:entra');
  // The userName is free again for a new hire.
  assert.equal((await call('POST', '/Users', scim, newUser('gail@corp.example'))).status, 201);
});

// @req FR-02
test('an existing Pin account with the same email is adopted, never the break-glass administrator', async () => {
  assert.equal(
    (await sso.admin(admin, 'PUT', '/identity/users/reviewer/email', { email: 'reviewer@corp.example' })).status,
    200,
  );
  const adopted = await call('POST', '/Users', scim, newUser('reviewer@corp.example'));
  assert.equal(adopted.status, 201);
  assert.equal(adopted.body.id, 'reviewer');
  assert.equal((await events('scim.user-adopted')).length, 1);
  await sso.admin(admin, 'PUT', '/identity/users/admin/email', { email: 'root@corp.example' });
  const settings = (await sso.service.request('GET', '/identity/settings', admin)).body;
  const named = await sso.admin(admin, 'PUT', '/identity/settings', {
    version: settings.version,
    allowPassword: true,
    breakGlassAdminId: 'admin',
    stepUpRequireMfa: false,
  });
  assert.equal(named.status, 200, JSON.stringify(named.body));
  const refused = await call('POST', '/Users', scim, newUser('root@corp.example'));
  assert.equal(refused.status, 409);
  assert.equal((await sso.service.c.store.get('user', 'admin', demoScope))?.active, true);
});

// @req FR-02 FR-01
test('an email belongs to one account: case and Unicode variants, and the local path, collide with a 409 uniqueness', async () => {
  const first = await call('POST', '/Users', scim, newUser('iris@corp.example'));
  assert.equal(first.status, 201, JSON.stringify(first.body));
  // Full-width letters fold to the same address under NFKC; upper case under lower casing.
  for (const variant of ['ＩＲＩＳ@corp.example', 'Iris@CORP.example'])
    for (const body of [
      newUser(`iris-${randomBytes(2).toString('hex')}`, { emails: [{ value: variant, primary: true }] }),
      newUser(variant),
    ]) {
      const duplicate = await call('POST', '/Users', scim, body);
      assert.equal(duplicate.status, 409, `${variant}: ${JSON.stringify(duplicate.body)}`);
      assert.equal(duplicate.body.scimType, 'uniqueness');
    }
  // A local account's address (set by an administrator) is not taken over by a SCIM change either.
  assert.equal(
    (await sso.admin(admin, 'PUT', '/identity/users/employee/email', { email: 'fay@corp.example' })).status,
    200,
  );
  const other = await call('POST', '/Users', scim, newUser('gus@corp.example'));
  assert.equal(other.status, 201);
  const taken = await patch(other.body.id, [
    { op: 'replace', path: 'emails[type eq "work"].value', value: 'FAY@corp.example' },
  ]);
  assert.equal(taken.status, 409, JSON.stringify(taken.body));
  assert.equal(taken.body.scimType, 'uniqueness');
  // And the local path refuses an address SCIM already holds, in another case.
  const local = await sso.admin(admin, 'PUT', '/identity/users/employee/email', { email: 'IRIS@corp.example' });
  assert.equal(local.status, 409);
  const stored = (await sso.service.c.store.list('user', demoScope)).filter(u => u.email === 'iris@corp.example');
  assert.equal(stored.length, 1);
});

// @req FR-02 INV-01 M3-3
test('a workspace SCIM token cannot see or change another workspace, and a revoked token stops working', async () => {
  await sso.service.c.store.put(
    'workspace',
    { id: otherScope.workspace, tenant: otherScope.tenant, name: 'B' },
    otherScope,
  );
  const otherToken = 'scim_' + randomBytes(32).toString('base64url');
  await sso.service.c.store.put(
    'scim-token',
    {
      id: digest(otherToken),
      tokenId: 'b-token',
      name: 'okta',
      createdBy: 'b-admin',
      createdAt: new Date().toISOString(),
      revoked: false,
    },
    otherScope,
  );
  const theirs = await call('POST', '/Users', otherToken, newUser('hal@other.example'));
  assert.equal(theirs.status, 201);
  assert.equal((await call('GET', `/Users/${theirs.body.id}`, scim)).status, 404);
  assert.equal((await patch(theirs.body.id, [{ op: 'replace', path: 'active', value: false }])).status, 404);
  assert.equal((await call('DELETE', `/Users/${theirs.body.id}`, scim)).status, 404);
  const listed = await call('GET', '/Users?filter=' + encodeURIComponent('userName eq "hal@other.example"'), scim);
  assert.equal(listed.body.totalResults, 0);
  assert.equal((await sso.service.c.store.get('user', theirs.body.id, otherScope))?.active, true);
  assert.equal((await events('scim.user-created', otherScope)).at(-1)!.actorId, 'scim:okta');

  const spare = await sso.admin(admin, 'POST', '/identity/scim-tokens', { name: 'spare' });
  const revoked = await sso.admin(admin, 'DELETE', `/identity/scim-tokens/${spare.body.id}`, {});
  assert.equal(revoked.status, 200);
  assert.equal((await call('GET', '/Users', spare.body.token)).status, 401);
  assert.equal((await events('scim.token-revoked')).length, 1);
});

/** An approved, active schedule owned by `ownerId`, with its delegation, written straight to the store. */
async function activeSchedule(ownerId: string) {
  const c = sso.service.c;
  const id = 'sched-' + randomBytes(4).toString('hex');
  const revision = {
    id: revisionId(id, 1),
    scheduleId: id,
    version: 1,
    workspace: demoScope.workspace,
    agentId: 'agent-x',
    agentVersion: 1,
    agentName: 'Synthetic agent',
    input: 'Synthetic weekly summary',
    timing: { kind: 'interval', intervalMinutes: 60 },
    timezone: 'UTC',
    catchUp: 'skip',
    requireTools: false,
    capUsdPerFiring: 0,
    startingDeadlineMinutes: 10,
    delegationDays: 7,
    reason: 'Synthetic schedule',
    proposedBy: ownerId,
    createdAt: new Date().toISOString(),
  };
  const head = {
    id,
    ownerId,
    workspace: demoScope.workspace,
    agentId: 'agent-x',
    consecutiveFailures: 0,
    status: 'active',
    latestVersion: 1,
    approvedVersion: 1,
    versions: { 1: { status: 'approved' } },
    nextFireAt: Date.now() + 3_600_000,
  };
  await c.store.transaction(async tx => {
    await c.store.put('schedule-revision', revision, demoScope, tx);
    await c.store.put('schedule', head, demoScope, tx);
    await grantDelegation(c, demoScope, head, revision, tx);
  });
  return id;
}
