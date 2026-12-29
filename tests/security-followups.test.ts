// Regression tests for the open items closed after the internal security review (docs/security/security-review-2026-10.md).
process.env.PIN_MAX_GRANTS_PER_DEVICE = '3';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { scryptSync } from 'node:crypto';
import { TestService } from './harness.ts';
import { demoScope } from '../apps/server/src/store.ts';
import { datedDeactivations } from '../apps/server/src/audit-deactivations.ts';
import { heldOutsideScim } from '../apps/server/src/scim-model.ts';

let service: TestService;
const tokens: Record<string, string> = {};

before(async () => {
  service = await TestService.start();
  for (const name of ['admin', 'employee', 'reviewer']) tokens[name] = await service.login(name);
  await service.enableTestModel(tokens.admin);
  for (const [id, role] of [
    ['dana', 'employee'],
    ['ada', 'admin'],
    ['erin', 'employee'],
  ])
    await addUser(id, role);
  for (const id of ['dana', 'ada', 'erin']) tokens[id] = await service.login(id);
});
after(() => service.close());

async function addUser(id: string, role: string, extra: Record<string, unknown> = {}) {
  const user = service.c.auth.newHuman({ id, name: `Person ${id}`, role, password: service.password }, demoScope);
  await service.c.store.put('user', { ...user, ...extra }, demoScope);
}
const call = (method: string, path: string, token: string, body?: unknown) =>
  service.request(method, path, token, body);
const confirmed = (extra: Record<string, unknown> = {}) => ({
  reason: 'Synthetic security follow-up',
  password: service.password,
  ...extra,
});
const events = async (type: string) => (await service.c.store.events('demo')).filter(e => e.type === type);
const controlledRun = async (token = tokens.employee) =>
  (
    await call('POST', '/runs', token, {
      mode: 'documents',
      model: 'test',
      preset: 'completeness',
      input: 'Synthetic SOP checklist',
    })
  ).body;

// @req INV-01 INV-04
test('SR-19 an assigned reviewer can neither start inference on nor cancel another person run', async () => {
  const run = await controlledRun();
  assert.ok(run.reviewers.includes('reviewer'));
  const before = (await events('run.inspected')).length;
  assert.equal((await call('POST', `/runs/${run.id}/infer`, tokens.reviewer, { input: 'Spend it' })).status, 403);
  assert.equal((await events('run.inspected')).length, before, 'a refused attempt is not logged as a review read');
  const stored = (await service.c.store.get('run', run.id, demoScope))!;
  await service.c.store.put('run', { ...stored, status: 'running' }, demoScope);
  assert.equal((await call('POST', `/runs/${run.id}/cancel`, tokens.reviewer)).status, 403);
  assert.equal((await service.c.store.get('run', run.id, demoScope))!.status, 'running');
  const cancelled = await call('POST', `/runs/${run.id}/cancel`, tokens.employee);
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.status, 'cancelled');
});

// @req INV-01 FR-02
test('SR-19 an administrator stops any run only as a confirmed emergency stop and sees no content', async () => {
  const chat = (
    await call('POST', '/runs', tokens.employee, { mode: 'chat', model: 'test', preset: 'general', input: 'Private' })
  ).body;
  assert.ok(chat.id, JSON.stringify(chat));
  // Let the synthetic run finish, then mark it running as a stuck run would be.
  const status = async () => (await service.c.store.get('run', chat.id, demoScope))!.status;
  for (let i = 0; i < 100 && ['queued', 'running'].includes(await status()); i++)
    await new Promise(r => setTimeout(r, 50));
  const stored = (await service.c.store.get('run', chat.id, demoScope))!;
  await service.c.store.put('run', { ...stored, status: 'running' }, demoScope);
  assert.equal((await call('POST', `/runs/${chat.id}/cancel`, tokens.admin)).status, 403);
  const path = `/admin/runs/${chat.id}/cancel`;
  assert.equal((await call('POST', path, tokens.admin, { password: service.password })).status, 400);
  assert.equal((await call('POST', path, tokens.reviewer, confirmed())).status, 403);
  const stopped = await call('POST', path, tokens.admin, confirmed());
  assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
  assert.deepEqual(stopped.body, { id: chat.id, status: 'cancelled' });
  const [event] = (await service.c.store.events('demo', chat.id)).filter(e => e.type === 'run.cancelled');
  assert.equal(event.actorId, 'admin');
  assert.equal(event.data.emergencyStop, true);
  assert.equal(event.data.reason, 'Synthetic security follow-up');
});

// @req FR-02 M3-3 M5-1
test('SR-14 an administrator revokes an API key at once, with reason and confirmation', async () => {
  const key = await call(
    'POST',
    '/api-keys',
    tokens.admin,
    confirmed({ name: 'Synthetic client', scopes: ['runs:read'] }),
  );
  assert.equal((await call('GET', '/budget', key.body.token)).status, 200);
  const listed = (await call('GET', '/admin/access', tokens.admin)).body;
  assert.ok(listed.apiKeys.some((k: any) => k.id === key.body.actor.id && k.expiresAt > Date.now()));
  assert.equal((await call('GET', '/admin/access', tokens.employee)).status, 403);
  const path = `/admin/api-keys/${key.body.actor.id}`;
  assert.equal((await call('DELETE', path, tokens.admin, { password: service.password })).status, 400);
  assert.equal((await call('DELETE', path, tokens.employee, confirmed())).status, 403);
  assert.equal((await call('DELETE', path, tokens.admin, confirmed({ password: 'wrong-password' }))).status, 401);
  const revoked = await call('DELETE', path, tokens.admin, confirmed());
  assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
  assert.equal((await call('GET', '/budget', key.body.token)).status, 401);
  assert.equal((await call('DELETE', path, tokens.admin, confirmed())).status, 404);
  const [event] = (await events('access.revoked')).filter(e => e.data.id === key.body.actor.id);
  assert.equal(event.data.target, 'api-key');
  assert.equal(event.data.reason, 'Synthetic security follow-up');
});

// @req FR-02 M3-3 INV-05
test('SR-14 an administrator revokes another person device and delegation; the owner unpairs their own', async () => {
  const device = (await call('POST', '/devices', tokens.employee, { name: 'Synthetic Mac' })).body;
  const grant = await call('POST', `/devices/${device.id}/grants`, device.token, { label: 'Folder' });
  assert.equal(grant.status, 200);
  const access = (await call('GET', '/admin/access', tokens.admin)).body;
  assert.ok(access.devices.some((d: any) => d.id === device.id && d.ownerId === 'employee'));
  assert.equal((await call('DELETE', `/admin/devices/${device.id}`, tokens.admin, confirmed())).status, 200);
  assert.equal((await call('GET', `/devices/${device.id}`, device.token)).status, 401);
  assert.equal((await service.c.store.get('grant', grant.body.id, demoScope))!.revoked, true);

  const key = await call('POST', '/api-keys', tokens.admin, confirmed({ name: 'Delegate', scopes: ['runs:read'] }));
  const delegation = await call('POST', '/delegations', tokens.employee, {
    clientId: key.body.actor.id,
    scopes: ['runs:read'],
    purpose: 'Synthetic delegation',
  });
  assert.equal((await call('GET', '/budget', delegation.body.token)).status, 200);
  const del = `/admin/delegations/${delegation.body.id}`;
  assert.equal((await call('DELETE', del, tokens.admin, confirmed())).status, 200);
  assert.equal((await call('GET', '/budget', delegation.body.token)).status, 401);

  const mine = (await call('POST', '/devices', tokens.erin, { name: 'Erin Mac' })).body;
  assert.deepEqual(
    (await call('GET', '/me/devices', tokens.erin)).body.map((d: any) => d.id),
    [mine.id],
  );
  assert.equal((await call('DELETE', `/me/devices/${mine.id}`, tokens.dana)).status, 404, 'not someone else');
  assert.equal((await call('DELETE', `/me/devices/${mine.id}`, mine.token)).status, 403, 'a session, not the device');
  assert.equal((await call('DELETE', `/me/devices/${mine.id}`, tokens.erin)).status, 200);
  assert.equal((await call('GET', `/devices/${mine.id}`, mine.token)).status, 401);
  assert.equal((await events('device.unpaired')).length, 1);
});

// @req FR-02 FR-03
test('SR-14 an administrator deactivates and reactivates a person; the audit review dates it', async () => {
  const path = (verb: string, id = 'dana') => `/admin/members/${id}/${verb}`;
  assert.equal((await call('POST', path('deactivate'), tokens.employee, confirmed())).status, 403);
  const off = await call('POST', path('deactivate'), tokens.admin, confirmed());
  assert.equal(off.status, 200, JSON.stringify(off.body));
  assert.ok(off.body.revoked.credentials >= 1);
  assert.equal((await call('GET', '/me', tokens.dana)).status, 401);
  assert.equal(
    (await service.request('POST', '/auth/login', undefined, { username: 'dana', password: service.password })).status,
    401,
  );
  const dated = await datedDeactivations(service.c.store.pool, 'demo');
  assert.ok(dated.get('dana'), 'user.deactivated is dated like a SCIM leaver');
  assert.equal((await call('POST', path('deactivate'), tokens.admin, confirmed())).status, 409);
  assert.equal((await call('POST', path('reactivate'), tokens.admin, confirmed())).status, 200);
  assert.ok(!(await datedDeactivations(service.c.store.pool, 'demo')).get('dana'));
  assert.equal(typeof (await service.login('dana')), 'string');
  assert.equal((await events('user.reactivated'))[0].data.userId, 'dana');
});

// @req FR-02 INV-04
test('SR-14 the break-glass account, oneself and SCIM-managed people cannot be deactivated here', async () => {
  const settings = (await call('GET', '/identity/settings', tokens.admin)).body;
  const named = await call('PUT', '/identity/settings', tokens.admin, {
    ...confirmed(),
    version: settings.version,
    allowPassword: true,
    breakGlassAdminId: 'ada',
    stepUpRequireMfa: false,
  });
  assert.equal(named.status, 200, JSON.stringify(named.body));
  const refused = await call('POST', '/admin/members/ada/deactivate', tokens.admin, confirmed());
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /break-glass/);
  assert.match((await call('POST', '/admin/members/admin/deactivate', tokens.admin, confirmed())).body.error, /own/);
  await addUser('scim-sam', 'employee', { scimManaged: true, scimOrigin: 'created' });
  const scim = await call('POST', '/admin/members/scim-sam/deactivate', tokens.admin, confirmed());
  assert.equal(scim.status, 409);
  assert.match(scim.body.error, /SCIM/);
});

// @req FR-03 INV-04
test('SR-16 a legacy password hash is verified and replaced on the next sign-in', async () => {
  const salt = 'aa'.repeat(16);
  const legacy = scryptSync(service.password, salt, 64).toString('hex');
  await addUser('lee', 'employee');
  const user = (await service.c.store.get('user', 'lee', demoScope))!;
  await service.c.store.put('user', { ...user, salt, password: legacy }, demoScope);
  assert.equal(typeof (await service.login('lee')), 'string');
  const rehashed = (await service.c.store.get('user', 'lee', demoScope))!;
  assert.match(rehashed.password, /^\$scrypt\$ln=16,r=8,p=2\$/);
  assert.equal(rehashed.salt, undefined);
  assert.equal(typeof (await service.login('lee')), 'string');
  const wrong = await service.request('POST', '/auth/login', undefined, { username: 'lee', password: 'nope' });
  assert.equal(wrong.status, 401);
});

// @req FR-03
test('SR-16 hashing runs off the event loop, and unknown usernames cost as much as known ones', async () => {
  const attempt = async (username: string) => {
    const start = performance.now();
    await service.request('POST', '/auth/login', undefined, { username, password: 'not-the-password' });
    return performance.now() - start;
  };
  let lag = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    lag = Math.max(lag, performance.now() - last - 5);
    last = performance.now();
  }, 5);
  const known = [await attempt('erin'), await attempt('erin'), await attempt('erin')].sort((a, b) => a - b)[1];
  const unknown = [await attempt('nobody-x'), await attempt('nobody-x'), await attempt('nobody-x')].sort(
    (a, b) => a - b,
  )[1];
  clearInterval(timer);
  assert.ok(unknown > known * 0.5, `unknown ${unknown.toFixed(0)} ms vs known ${known.toFixed(0)} ms`);
  assert.ok(lag < 100, `event loop stalled ${lag.toFixed(0)} ms`);
});

// @req FR-03 INV-04
test('SR-16 five wrong password confirmations in ten minutes pause confirmation for that person', async () => {
  const change = (password: string) =>
    call('PUT', '/admin/budget-settings', tokens.ada, { resetDay: 1, utcOffsetMinutes: 0, ...confirmed({ password }) });
  for (let i = 0; i < 5; i++) assert.equal((await change('wrong-password')).status, 401);
  const locked = await change(service.password);
  assert.equal(locked.status, 429);
  assert.match(locked.body.error, /paused/);
  const [event] = (await events('auth.failed')).filter(e => e.actorId === 'ada');
  assert.equal(event.data.reason, 'confirmation-locked');
  assert.equal(event.data.failures, 5);
  // Another administrator is not affected.
  const other = await call('PUT', '/admin/budget-settings', tokens.admin, {
    resetDay: 1,
    utcOffsetMinutes: 0,
    ...confirmed(),
  });
  assert.equal(other.status, 200, JSON.stringify(other.body));
});

// @req INV-04 FR-02
test('SR-15 SCIM never adopts or changes administrators or duty holders created outside SCIM', async () => {
  const token = (await call('POST', '/identity/scim-tokens', tokens.admin, confirmed({ name: 'synthetic' }))).body
    .token;
  const scim = (method: string, path: string, body?: unknown) =>
    service.app
      .inject({
        method: method as any,
        url: '/scim/v2' + path,
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/scim+json' },
        payload: body === undefined ? undefined : JSON.stringify(body),
      })
      .then(r => ({ status: r.statusCode, body: r.body ? r.json() : undefined }));
  const resource = (userName: string) => ({
    schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
    userName,
    emails: [{ value: userName, type: 'work', primary: true }],
    active: true,
  });
  await addUser('alma', 'admin', { email: 'alma@corp.example' });
  await addUser('quin', 'employee', { email: 'quin@corp.example', roles: ['qa'] });
  for (const email of ['alma@corp.example', 'quin@corp.example']) {
    const refused = await scim('POST', '/Users', resource(email));
    assert.equal(refused.status, 409, email);
    assert.match(refused.body.detail, /administrator manages it in Pin/);
  }
  // An account adopted before this rule cannot be changed or switched off through SCIM either.
  await addUser('olga', 'admin', { email: 'olga@corp.example', scimManaged: true, userName: 'olga@corp.example' });
  const patch = {
    schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
    Operations: [{ op: 'replace', path: 'active', value: false }],
  };
  assert.equal((await scim('PATCH', '/Users/olga', patch)).status, 409);
  assert.equal((await scim('DELETE', '/Users/olga')).status, 409);
  assert.equal((await service.c.store.get('user', 'olga', demoScope))!.active, true);
  // A person SCIM created stays SCIM's leaver even after Pin made them an administrator.
  const created = await scim('POST', '/Users', resource('fresh@corp.example'));
  assert.equal(created.status, 201);
  const user = (await service.c.store.get('user', created.body.id, demoScope))!;
  await service.c.store.put('user', { ...user, role: 'admin' }, demoScope);
  assert.equal((await scim('PATCH', `/Users/${created.body.id}`, patch)).status, 200);
  assert.equal(heldOutsideScim({ id: 'scim-1', role: 'admin' }), false);
  assert.equal(heldOutsideScim({ id: 'local', role: 'employee', roles: ['privacy'] }), true);
});

// @req INV-05
test('SR-28 a device holds a bounded number of active folder grants', async () => {
  const device = (await call('POST', '/devices', tokens.reviewer, { name: 'Grant Mac' })).body;
  const create = () => call('POST', `/devices/${device.id}/grants`, device.token, { label: 'Folder' });
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await create()).body.id);
  const capped = await create();
  assert.equal(capped.status, 409);
  assert.match(capped.body.error, /already holds 3 active folder grants/);
  assert.equal((await call('DELETE', `/devices/${device.id}/grants/${ids[0]}`, device.token)).status, 200);
  assert.equal((await create()).status, 200);
});
