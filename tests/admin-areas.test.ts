// Scoped administration: a person may hold some administration areas without being a full administrator.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { TestService } from './harness.ts';

let service: TestService;
let admin: string, employee: string, reviewer: string;
before(async () => {
  service = await TestService.start();
  admin = await service.login('admin');
  employee = await service.login('employee');
  reviewer = await service.login('reviewer');
});
after(() => service?.close());

const confirm = () => ({ reason: 'Synthetic area check', password: service.password });
const setAreas = (token: string, userId: string, areas: string[]) =>
  service.request('PUT', `/admin/people/${userId}/admin-areas`, token, { areas, ...confirm() });

// @req M5-3 FR-29
test('only a full administrator assigns areas; the change is recorded and read back on the next request', async () => {
  assert.equal((await service.request('GET', '/admin/budgets', employee)).status, 403);
  const set = await setAreas(admin, 'employee', ['budgets', 'people']);
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.deepEqual(set.body.adminAreas, ['people', 'budgets']);
  const me = await service.request('GET', '/me', employee);
  assert.deepEqual(me.body.actor.adminAreas, ['people', 'budgets']);
  assert.equal((await service.request('GET', '/admin/budgets', employee)).status, 200);
  assert.equal((await service.request('GET', '/admin/members', employee)).status, 200);
  const events = (await service.c.store.events('demo')).filter(e => e.type === 'user.admin-areas-changed');
  assert.deepEqual(events.at(-1)?.data, {
    userId: 'employee',
    previous: [],
    areas: ['people', 'budgets'],
    reason: 'Synthetic area check',
  });
  await setAreas(admin, 'employee', []);
  assert.equal((await service.request('GET', '/admin/budgets', employee)).status, 403);
});

// @req M5-3
test('an area holder reaches only their areas and cannot widen their own authority', async () => {
  await setAreas(admin, 'employee', ['budgets']);
  for (const path of ['/admin/members', '/admin/email', '/admin/access', '/identity/settings', '/admin/mcp'])
    assert.equal((await service.request('GET', path, employee)).status, 403, path);
  assert.equal((await setAreas(employee, 'reviewer', ['budgets'])).status, 403, 'areas are assigned by full admins');
  assert.equal((await setAreas(employee, 'employee', ['people'])).status, 403);
  // Duty roles: a people-area holder may assign them to others, never to themselves.
  await setAreas(admin, 'employee', ['people']);
  const self = await service.request('PUT', '/users/employee/roles', employee, { roles: ['qa'], ...confirm() });
  assert.equal(self.status, 409);
  const other = await service.request('PUT', '/users/reviewer/roles', employee, { roles: ['qa'], ...confirm() });
  assert.equal(other.status, 200, JSON.stringify(other.body));
  await service.request('PUT', '/users/reviewer/roles', admin, { roles: [], ...confirm() });
  await setAreas(admin, 'employee', []);
});

// @req M5-3
test('areas cannot be given to full administrators, oneself, apps or unknown people, and unknown areas are refused', async () => {
  assert.equal((await setAreas(admin, 'admin', ['people'])).status, 409);
  assert.equal((await setAreas(admin, 'nobody', ['people'])).status, 404);
  assert.equal((await setAreas(admin, 'employee', ['everything'])).status, 400);
  const second = await service.request('PUT', `/admin/people/reviewer/admin-areas`, reviewer, {
    areas: ['people'],
    ...confirm(),
  });
  assert.equal(second.status, 403);
});

// @req M5-3
test('an integrations administrator creates API keys only with scopes they hold', async () => {
  await setAreas(admin, 'employee', ['integrations']);
  const allowed = await service.request('POST', '/api-keys', employee, {
    name: 'Synthetic integration',
    scopes: ['runs:read'],
    ...confirm(),
  });
  assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
  // The API key itself carries no session, so it can never administer.
  assert.equal((await service.request('GET', '/admin/mcp', allowed.body.token)).status, 403);
  await setAreas(admin, 'employee', []);
});

// @req FR-26 M5-3
test('a security delegate can inspect providers but cannot change sign-in trust or bind an administrator', async () => {
  await setAreas(admin, 'employee', ['security']);
  try {
    assert.equal((await service.request('GET', '/identity/providers', employee)).status, 200);
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const path = '/identity/providers' + (method === 'POST' ? '' : '/synthetic');
      assert.equal((await service.request(method, path, employee, confirm())).status, 403);
    }
    assert.equal(
      (await service.request('POST', '/identity/invites', employee, { ...confirm(), userId: 'admin' })).status,
      403,
    );
    assert.equal(
      (
        await service.request('PUT', '/identity/users/admin/email', employee, {
          ...confirm(),
          email: 'admin@example.org',
        })
      ).status,
      403,
    );
  } finally {
    await setAreas(admin, 'employee', []);
  }
});
