// The console Home overview: who may read it, that each caller sees only their own pages, and what the detectors find.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { TestService } from './harness.ts';
import { demoScope } from '../apps/server/src/store.ts';

let service: TestService;
let admin: string, employee: string, reviewer: string;
const emp = { id: 'employee', workspace: 'demo', tenant: 'demo-org' };
const confirm = () => ({ reason: 'Synthetic overview check', password: service.password });
const overview = (token: string) => service.request('GET', '/admin/overview', token);
const setAreas = (areas: string[]) =>
  service.request('PUT', '/admin/people/employee/admin-areas', admin, { areas, ...confirm() });
const ids = (body: any) => body.attention.map((a: any) => a.id);

before(async () => {
  service = await TestService.start();
  [admin, employee, reviewer] = await Promise.all(['admin', 'employee', 'reviewer'].map(u => service.login(u)));
});
after(() => service?.close());

// @req FR-26 M5-3
test('a person without an area or duty role cannot read the overview; a full administrator can', async () => {
  assert.equal((await overview(employee)).status, 403);
  assert.equal((await service.request('GET', '/admin/overview')).status, 401);
  const full = await overview(admin);
  assert.equal(full.status, 200, JSON.stringify(full.body));
  assert.ok(Array.isArray(full.body.attention));
  assert.match(full.body.status.people, /^\d+ people?$/);
  assert.ok(['On', 'Off'].includes(full.body.status.mcp));
});

// @req FR-26 FR-21
test('an email provider that is not set up is reported, and the sidebar label says so', async () => {
  const body = (await overview(admin)).body;
  assert.equal(body.status.email, 'Not set up');
  assert.ok(ids(body).includes('email-not-set-up'));
  assert.equal(body.attention.find((a: any) => a.id === 'email-not-set-up').page, 'email');
});

// @req FR-26 FR-21
test('uncertain email deliveries and waiting use cases or model routes become actions', async () => {
  await service.c.store.put(
    'email-outbox',
    {
      id: 'm1',
      workspace: 'demo',
      notificationId: 'n-m1',
      recipientId: 'employee',
      category: 'decisions',
      to: 'emp@example.test',
      subject: 'A decision is waiting',
      text: 'Open Pin to see it.',
      status: 'uncertain',
      attempts: 1,
      nextAttempt: Date.now(),
      createdAt: new Date().toISOString(),
    },
    demoScope,
  );
  const head = {
    id: 'uc-waiting',
    workspace: 'demo',
    latestVersion: 1,
    approvedVersion: null,
    versions: { 1: { status: 'proposed' } },
  };
  await service.c.store.put('usecase', head, demoScope);
  await service.c.store.put('model', { ...head, id: 'route-waiting', route: 'route-waiting' }, demoScope);
  const body = (await overview(admin)).body;
  assert.equal(body.counts.uncertainEmails, 1);
  assert.equal(body.status.email, '1 uncertain');
  assert.deepEqual(
    ['email-uncertain', 'usecase-waiting', 'model-waiting'].filter(id => !ids(body).includes(id)),
    [],
  );
  assert.equal(body.status.usecases, '1 waiting');
  assert.equal(body.status.models, '1 waiting');
  assert.ok(body.attention.every((a: any) => a.severity === 'action' || a.id === 'email-not-set-up'));
});

// @req FR-26 INV-09
test('uncertain budget reservations and budgets at their limit are reported', async () => {
  const { budget } = service.c;
  const attempt = await budget.admit({
    actor: emp,
    runId: 'run-overview',
    attemptId: 'attempt-overview',
    estimateUsd: 0.1,
  });
  await budget.settle({ id: attempt.reservationId, outcome: 'failed', usage: { input: 1, output: 1 } }, emp, {
    inputPricePerMillion: 2,
    outputPricePerMillion: 10,
  });
  const before = (await overview(admin)).body;
  assert.equal(before.counts.uncertainReservations, 1);
  assert.ok(ids(before).includes('budget-uncertain'));
  const cap = await service.request('PUT', '/admin/budgets/user/employee', admin, { capUsd: 0.1, ...confirm() });
  assert.equal(cap.status, 200, JSON.stringify(cap.body));
  const after = (await overview(admin)).body;
  assert.equal(after.status.budgets, '1 near limit');
  const item = after.attention.find((a: any) => a.id === 'budget-user');
  assert.equal(item.severity, 'action');
  assert.match(item.title, /used up/);
});

// @req FR-26
test('an API key that expires within seven days is reported; a distant one is not', async () => {
  const day = 86_400_000;
  const key = (id: string, days: number) => ({
    id,
    kind: 'api',
    actorId: 'x',
    scopes: [],
    expiresAt: Date.now() + days * day,
  });
  await service.c.store.put('credential', key('k-soon', 2), demoScope);
  await service.c.store.put('credential', key('k-far', 20), demoScope);
  const body = (await overview(admin)).body;
  assert.equal(body.counts.keysExpiring, 1);
  assert.equal(body.status['api-keys'], '1 expiring');
});

// @req FR-26 M5-3
test('a budgets-area holder sees only budget items and status', async () => {
  assert.equal((await setAreas(['budgets'])).status, 200);
  const res = await overview(employee);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual([...new Set(res.body.attention.map((a: any) => a.page))], ['budgets']);
  // People opens for budget holders too (teams are assigned there), so its count and status appear.
  assert.deepEqual(Object.keys(res.body.status).sort(), ['budgets', 'people']);
  assert.deepEqual(Object.keys(res.body.counts).sort(), ['budgetsNearLimit', 'people', 'uncertainReservations']);
  await setAreas([]);
  assert.equal((await overview(employee)).status, 403);
});

// @req FR-26 FR-05
test('a QA duty holder sees the audit review item and nothing else', async () => {
  const roles = await service.request('PUT', '/users/reviewer/roles', admin, { roles: ['qa'], ...confirm() });
  assert.equal(roles.status, 200, JSON.stringify(roles.body));
  await service.c.store.put(
    'audit-review',
    {
      id: 'old-review',
      workspace: 'demo',
      from: '2019-12-01T00:00:00.000Z',
      to: '2020-01-01T00:00:00.000Z',
      summary: {},
      summaryDigest: 'x',
      findings: [],
      signedBy: 'reviewer',
      signedAt: '2020-01-02T00:00:00.000Z',
      meaning: 'Reviewed',
      reason: 'Synthetic review',
      freshAuth: {},
    },
    demoScope,
  );
  const res = await overview(reviewer);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(ids(res.body), ['audit-review-overdue']);
  assert.equal(res.body.status['audit-review'], 'Overdue');
  assert.deepEqual(Object.keys(res.body.status), ['audit-review']);
  await service.request('PUT', '/users/reviewer/roles', admin, { roles: [], ...confirm() });
});
