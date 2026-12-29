import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { TestService } from './harness.ts';
import { defaultIdentitySettings } from '../apps/server/src/identity-settings.ts';
import { demoScope } from '../apps/server/src/store.ts';

let service: TestService;
let qa: string;
const call = (method: string, path: string, token?: string, body?: unknown) =>
  service.request(method, path, token, body);
const failedEvents = async () =>
  (await service.c.store.events(demoScope.workspace)).filter(e => e.type === 'auth.failed');
const summary = async () => {
  await new Promise(resolve => setTimeout(resolve, 1200));
  const to = new Date(Date.now() - 1000).toISOString();
  const from = new Date(Date.now() - 86400000).toISOString();
  return (await call('GET', `/audit-reviews/summary?from=${from}&to=${to}`, qa)).body.summary;
};

before(async () => {
  service = await TestService.start();
  const admin = await service.login('admin');
  for (const id of ['mallory', 'dora']) {
    const user = service.c.auth.newHuman({ id, name: id, role: 'employee', password: service.password }, demoScope);
    await service.c.store.put('user', user, demoScope);
  }
  const quinn = service.c.auth.newHuman(
    { id: 'quinn', name: 'Quinn', role: 'employee', password: service.password },
    demoScope,
  );
  await service.c.store.put('user', quinn, demoScope);
  const assigned = await call('PUT', '/users/quinn/roles', admin, {
    roles: ['qa'],
    reason: 'QA reviewer',
    password: service.password,
  });
  assert.equal(assigned.status, 200, JSON.stringify(assigned.body));
  qa = await service.login('quinn');
});
after(() => service.close());

// @req FR-05 INV-07
test('failed password sign-ins leave a bounded, content-free Trail record, counted by the audit review', async () => {
  const typed = 'typed-wrong-password-4471';
  for (let n = 0; n < 12; n++)
    assert.equal((await call('POST', '/auth/login', undefined, { username: 'mallory', password: typed })).status, 401);
  const events = (await failedEvents()).filter(e => e.actorId === 'mallory');
  // First failure, then the tenth: not twelve events.
  assert.deepEqual(
    events.map(e => e.data.failures),
    [1, 9],
  );
  assert.equal(events[0].data.reason, 'invalid-credentials');
  assert.equal(events[0].data.method, 'local-password');
  assert.ok(!JSON.stringify(events).includes(typed), 'the typed password never reaches the Trail');

  const s = await summary();
  assert.equal(s.sections.failedAuthentications.rows.filter((r: any) => r.type === 'auth.failed').length, 2);
  const flag = s.flags.find((f: any) => f.id === 'repeated-auth-failures');
  assert.match(flag.detail, /mallory: 10/, 'the review adds the sampled counts back up');
});

// @req FR-05 INV-07
test('unknown usernames and a correct password are not recorded as failures', async () => {
  const before = (await failedEvents()).length;
  assert.equal((await call('POST', '/auth/login', undefined, { username: 'nobody-here', password: 'x' })).status, 401);
  assert.equal((await failedEvents()).length, before, 'no workspace owns an unknown username');
  assert.equal(
    (await call('POST', '/auth/login', undefined, { username: 'dora', password: service.password })).status,
    200,
  );
  assert.equal((await failedEvents()).length, before);
});

// @req FR-05 INV-07
test('a refusal because password sign-in is switched off is recorded with its own reason', async () => {
  await service.c.store.put(
    'identity-settings',
    { ...defaultIdentitySettings, version: 1, allowPassword: false, breakGlassAdminId: 'admin' },
    demoScope,
  );
  try {
    const refused = await call('POST', '/auth/login', undefined, { username: 'dora', password: service.password });
    assert.equal(refused.status, 403);
    const last = (await failedEvents()).filter(e => e.actorId === 'dora').at(-1)!;
    assert.equal(last.data.reason, 'password-sign-in-disabled');
  } finally {
    await service.c.store.put('identity-settings', { ...defaultIdentitySettings, version: 2 }, demoScope);
  }
});

// @req FR-05 FR-02
test('events by a deactivated user are judged against the dated deactivation event', async () => {
  const store = service.c.store;
  const dora = (await store.get('user', 'dora', demoScope))!;
  await store.put('user', { ...dora, active: false }, demoScope);
  await store.event({ id: 'scim:test', workspace: demoScope.workspace }, 'scim.user-deactivated', {
    userId: 'dora',
    userName: 'dora',
    active: false,
  });
  const before = await summary();
  assert.ok(
    !before.flags.some((f: any) => f.id === 'deactivated-user-events' && /dora/.test(f.detail)),
    'everything dora did happened before the deactivation',
  );
  await store.event({ id: 'dora', workspace: demoScope.workspace }, 'auth.login', {});
  const flagged = (await summary()).flags.find((f: any) => f.id === 'deactivated-user-events');
  assert.match(flagged.detail, /dora: 1 after deactivation at \d{4}-/);
  // Reactivated: the latest SCIM event decides, so nothing is judged.
  await store.put('user', dora, demoScope);
  await store.event({ id: 'scim:test', workspace: demoScope.workspace }, 'scim.user-reactivated', { userId: 'dora' });
  assert.ok(!(await summary()).flags.some((f: any) => f.id === 'deactivated-user-events' && /dora/.test(f.detail)));
});
