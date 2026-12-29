import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { TestService } from './harness.ts';
import { demoScope } from '../apps/server/src/store.ts';

// A tab names the workspace it shows; the server refuses its requests once the session moved elsewhere.
let service: TestService;
let admin: string;

before(async () => {
  service = await TestService.start();
  admin = await service.login('admin');
});
after(() => service.close());

const shown = (workspace: string) => ({ 'x-pin-workspace': workspace });
const setCap = (capUsd: number, headers: Record<string, string> = {}) =>
  service.request(
    'PUT',
    '/admin/budgets/user/employee',
    admin,
    { capUsd, reason: 'Synthetic cap', password: service.password },
    headers,
  );
const capEvents = async () =>
  (await service.c.store.events('demo')).filter(e => e.type.startsWith('budget.') && e.data?.subjectId === 'employee');

// @req INV-01 M2-4
test('a write from a tab that shows another workspace is refused before it runs, and nothing is recorded', async () => {
  const before = (await capEvents()).length;
  const refused = await setCap(3, shown('other-workspace'));
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'PIN_WORKSPACE_MISMATCH');
  assert.equal(await service.c.store.get('budget-policy', 'user:employee', demoScope), undefined);
  assert.equal((await capEvents()).length, before);
  const read = await service.request('GET', '/admin/budgets', admin, undefined, shown('other-workspace'));
  assert.equal(read.status, 409);
});

// @req INV-01 M2-4
test('a matching header and no header both pass', async () => {
  assert.equal((await setCap(4, shown('demo'))).status, 200);
  assert.equal((await setCap(5)).status, 200);
  assert.equal((await service.c.store.get('budget-policy', 'user:employee', demoScope))?.capUsd, 5);
});

// @req INV-01 M2-4
test('sign-in and the calls that tell a tab where its session is pass with a mismatching header', async () => {
  const other = shown('other-workspace');
  assert.equal((await service.request('GET', '/me', admin, undefined, other)).status, 200);
  assert.equal((await service.request('GET', '/me/workspaces', admin, undefined, other)).status, 200);
  const login = await service.request(
    'POST',
    '/auth/login',
    undefined,
    { username: 'employee', password: service.password },
    other,
  );
  assert.equal(login.status, 200);
});

// The router percent-decodes before matching: a disguised path is still the route it reaches, and is checked.
// @req INV-01 M2-4
test('a percent-encoded path to a checked route is refused like the plain one', async () => {
  const disguised = await service.app.inject({
    method: 'GET',
    url: '/%61pi/v1/admin/budgets',
    headers: { authorization: 'Bearer ' + admin, ...shown('other-workspace') },
  });
  assert.equal(disguised.statusCode, 409, disguised.body);
  assert.equal(disguised.json().code, 'PIN_WORKSPACE_MISMATCH');
  const me = await service.app.inject({
    method: 'GET',
    url: '/%61pi/v1/me',
    headers: { authorization: 'Bearer ' + admin, ...shown('other-workspace') },
  });
  assert.equal(me.statusCode, 200, me.body);
});
