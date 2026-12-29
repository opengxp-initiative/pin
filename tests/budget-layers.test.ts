import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { TestService } from './harness.ts';
import { periodEnd, periodStart } from '../apps/server/src/budget-period.ts';

let service: TestService;
let admin: string, employee: string, reviewer: string;
const emp = { id: 'employee', workspace: 'demo', tenant: 'demo-org' };
const rev = { id: 'reviewer', workspace: 'demo', tenant: 'demo-org' };
const adminActor = { id: 'admin', workspace: 'demo', tenant: 'demo-org' };
let sequence = 0;
const next = (prefix = 'att') => `${prefix}-${++sequence}`;

before(async () => {
  service = await TestService.start();
  admin = await service.login('admin');
  employee = await service.login('employee');
  reviewer = await service.login('reviewer');
});
after(() => service.close());

const confirm = (reason = 'Synthetic budget setup') => ({ reason, password: service.password });
const setCap = (scope: string, subject: string, capUsd: number | null) =>
  service.request('PUT', `/admin/budgets/${scope}/${subject}`, admin, { capUsd, ...confirm() });
// Reservations on a credential other than the shared demo key, so only the configured layers apply.
const admit = (actor: typeof emp, estimateUsd: number, extra: Record<string, unknown> = {}) =>
  service.c.budget.admit({
    actor,
    runId: next('run'),
    attemptId: next(),
    estimateUsd,
    credentialRef: 'acme',
    ...extra,
  });
async function resetLayers() {
  for (const [scope, subject] of [
    ['user', 'employee'],
    ['user', 'reviewer'],
    ['workspace', 'demo'],
  ])
    await setCap(scope, subject, null);
  for (const t of (await service.request('GET', '/admin/teams', admin)).body) await setCap('team', t.id, null);
  for (const user of ['employee', 'reviewer']) await assign(user, []);
}
// Spend is per period, so each test lives in its own month and never sees another test's reservations.
const month = (n: number) => {
  service.c.budget.now = () => new Date(Date.UTC(2030, n, 10, 12));
};
const team = async (name: string) =>
  (await service.request('POST', '/admin/teams', admin, { name, ...confirm() })).body.id as string;
const assign = (userId: string, teamIds: string[], primaryTeamId?: string) =>
  service.request('PUT', `/admin/members/${userId}/teams`, admin, { teamIds, primaryTeamId, ...confirm() });

// @req INV-11 FR-12
test('the tightest layer refuses, and a person over their cap is blocked while others continue', async () => {
  month(1);
  await resetLayers();
  await setCap('user', 'employee', 1);
  await setCap('workspace', 'demo', 10);
  assert.equal((await admit(emp, 0.6)).layers.length, 2);
  await assert.rejects(admit(emp, 0.6), /Your monthly AI budget is used up/);
  const other = await admit(rev, 0.6);
  assert.deepEqual(
    other.layers.map(l => l.scope),
    ['workspace'],
  );
  await assert.rejects(admit(emp, 0.6), (e: any) => e.statusCode === 402);
  await setCap('workspace', 'demo', 1);
  await assert.rejects(admit(rev, 0.6), /workspace’s monthly AI budget/);
});

// @req FR-12
test('a team cap is shared by its members and only the primary team applies', async () => {
  month(2);
  await resetLayers();
  const red = await team('Red');
  const blue = await team('Blue');
  await setCap('team', red, 1);
  await setCap('team', blue, 100);
  assert.equal((await assign('employee', [red, blue], blue)).status, 200);
  assert.equal((await assign('reviewer', [red])).status, 200);
  await admit(emp, 0.7); // counts against blue only: employee's primary team
  await admit(rev, 0.5);
  await assert.rejects(admit(rev, 0.6), /team’s monthly AI budget/);
  await admit(emp, 0.9); // the red cap does not bind the employee
  const mine = (await service.request('GET', '/me/budget', employee)).body;
  assert.ok(mine.layers.some((l: any) => l.scope === 'team'));
  assert.equal((await assign('employee', [red, blue])).body.primaryTeamId, red);
  await assert.rejects(admit(emp, 0.6), /team’s monthly/);
});

// @req INV-11 FR-12
test('parallel reservations cannot overspend any layer', async () => {
  month(3);
  await resetLayers();
  await setCap('user', 'employee', 1);
  const results = await Promise.allSettled(Array.from({ length: 8 }, () => admit(emp, 0.3)));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 3);
});

// @req INV-11 M1-5
test('uncertain amounts keep counting against every layer until an administrator reconciles them', async () => {
  month(4);
  await resetLayers();
  await setCap('user', 'employee', 1);
  await setCap('workspace', 'demo', 1.2);
  const held = await admit(emp, 0.9);
  await service.c.budget.settle({ id: held.reservationId, outcome: 'uncertain' }, emp, {
    inputPricePerMillion: 1,
    outputPricePerMillion: 1,
  });
  await assert.rejects(admit(emp, 0.2), /Your monthly/);
  await assert.rejects(admit(rev, 0.5), /workspace’s monthly/, 'the workspace layer sees the uncertain amount too');
  await service.c.budget.reconcile(
    held.reservationId,
    { actualUsd: 0.1, basis: 'provider dashboard', reason: 'Synthetic' },
    adminActor,
    () => false,
  );
  await admit(emp, 0.5);
});

// @req FR-12
test('periods reset on the configured day with an injectable clock', async () => {
  await resetLayers();
  await setCap('user', 'employee', 1);
  const { budget } = service.c;
  budget.now = () => new Date('2026-01-15T10:00:00Z');
  await admit(emp, 0.9);
  await assert.rejects(admit(emp, 0.9), /monthly AI budget/);
  budget.now = () => new Date('2026-02-01T00:00:01Z');
  await admit(emp, 0.9);
  const reset = await service.request('PUT', '/admin/budget-settings', admin, {
    resetDay: 15,
    utcOffsetMinutes: 0,
    ...confirm(),
  });
  assert.equal(reset.status, 200);
  await assert.rejects(
    admit(emp, 0.9),
    /monthly AI budget/,
    'the February reservation still falls in the period that began 15 January',
  );
  budget.now = () => new Date('2026-02-15T00:00:01Z');
  await admit(emp, 0.9);
  await service.request('PUT', '/admin/budget-settings', admin, { resetDay: 1, utcOffsetMinutes: 0, ...confirm() });
});

// @req FR-12
test('period arithmetic honours the reset day and the UTC offset', () => {
  assert.equal(periodStart(new Date('2026-03-20T12:00:00Z')).toISOString(), '2026-03-01T00:00:00.000Z');
  assert.equal(
    periodStart(new Date('2026-03-10T12:00:00Z'), { resetDay: 15, utcOffsetMinutes: 0 }).toISOString(),
    '2026-02-15T00:00:00.000Z',
  );
  assert.equal(periodEnd(new Date('2026-12-20T12:00:00Z')).toISOString(), '2027-01-01T00:00:00.000Z');
  // UTC+2: a period starts at 22:00 UTC the evening before.
  assert.equal(
    periodStart(new Date('2026-03-31T23:00:00Z'), { resetDay: 1, utcOffsetMinutes: 120 }).toISOString(),
    '2026-03-31T22:00:00.000Z',
  );
});

// @req INV-11 FR-12
test('the shared demo key keeps its USD 4.50 ceiling in addition to every configured layer', async () => {
  month(5);
  await resetLayers();
  await setCap('workspace', 'demo', 1000);
  await assert.rejects(
    service.c.budget.admit({ actor: emp, runId: next('run'), attemptId: next(), estimateUsd: 4.6 }),
    /Cumulative dispatch budget exhausted/,
  );
  await service.c.budget.admit({ actor: emp, runId: next('run'), attemptId: 'demo-1', estimateUsd: 4 });
  await assert.rejects(
    service.c.budget.admit({ actor: rev, runId: next('run'), attemptId: next(), estimateUsd: 0.1 }),
    /active or interrupted/,
  );
  await service.c.budget.settle({ id: 'demo-1', outcome: 'completed', usage: { input: 1_000_000, output: 0 } }, emp, {
    inputPricePerMillion: 4,
    outputPricePerMillion: 0,
  });
  await assert.rejects(
    service.c.budget.admit({ actor: rev, runId: next('run'), attemptId: next(), estimateUsd: 0.6 }),
    /Cumulative dispatch budget exhausted/,
  );
  // A company route's spend does not touch the demo ceiling.
  await admit(rev, 0.6);
});

// @req FR-12 M5-1
test('admin changes need a reason and a fresh password, are recorded, and thresholds raise one event each', async () => {
  month(6);
  await resetLayers();
  assert.equal(
    (await service.request('PUT', '/admin/budgets/user/employee', employee, { capUsd: 5, ...confirm() })).status,
    403,
  );
  assert.equal(
    (
      await service.request('PUT', '/admin/budgets/user/employee', admin, {
        capUsd: 5,
        reason: 'x',
        password: service.password,
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await service.request('PUT', '/admin/budgets/user/employee', admin, {
        capUsd: 5,
        reason: 'Synthetic',
        password: 'wrong-password-here',
      })
    ).status,
    401,
  );
  assert.equal((await setCap('user', 'ghost', 5)).status, 404);
  await setCap('user', 'employee', 1);
  await admit(emp, 0.85);
  await admit(emp, 0.14);
  await admit(emp, 0.01).catch(() => undefined);
  const events = await service.c.store.events('demo');
  const thresholds = events.filter(
    e =>
      e.type === 'budget.threshold' &&
      e.data.subjectId === 'employee' &&
      e.data.periodStart === '2030-07-01T00:00:00.000Z',
  );
  assert.deepEqual(
    thresholds.map(e => e.data.threshold),
    [80, 100],
  );
  assert.ok(events.some(e => e.type === 'budget.policy-set' && e.data.reason === 'Synthetic budget setup'));
});

// @req FR-12 INV-09
test('an employee sees their own limits only, and nothing exposes other people’s spend', async () => {
  month(7);
  await resetLayers();
  const empty = (await service.request('GET', '/me/budget', employee)).body;
  assert.deepEqual(empty.layers, []);
  await setCap('user', 'employee', 2);
  await setCap('workspace', 'demo', 10);
  await admit(rev, 3);
  await admit(emp, 0.5);
  const mine = (await service.request('GET', '/me/budget', employee)).body;
  const user = mine.layers.find((l: any) => l.scope === 'user');
  assert.deepEqual([user.capUsd, user.usedUsd, user.exhausted], [2, 0.5, false]);
  const workspace = mine.layers.find((l: any) => l.scope === 'workspace');
  assert.deepEqual(Object.keys(workspace).sort(), ['exhausted', 'message', 'remainingUsd', 'scope']);
  assert.equal(workspace.remainingUsd, 6.5);
  await admit(emp, 1.5);
  const blocked = (await service.request('GET', '/me/budget', employee)).body.layers.find(
    (l: any) => l.scope === 'user',
  );
  assert.equal(blocked.exhausted, true);
  assert.match(blocked.message, /Ask your administrator/);
  assert.equal((await service.request('GET', '/admin/budgets', employee)).status, 403);
  // Per-person spend comes from the paged people directory, not the budget overview.
  const person = (await service.request('GET', '/admin/people/reviewer', admin)).body;
  assert.equal(person.budget.heldUsd, 3);
});

// @req FR-12 INV-01
test('budgets and teams stay inside their workspace', async () => {
  month(8);
  await resetLayers();
  const beta = await service.request('POST', '/workspaces', admin, {
    id: 'beta',
    name: 'Beta',
    adminId: 'beta-admin',
    adminName: 'Beta Admin',
    adminPassword: 'beta-admin-password-123',
    ...confirm('Provision beta'),
  });
  assert.equal(beta.status, 200, JSON.stringify(beta.body));
  const betaAdmin = await service.login('beta-admin', 'beta-admin-password-123');
  const demoTeam = await team('Isolated');
  const view = (await service.request('GET', '/admin/budgets', betaAdmin)).body;
  assert.equal(view.teams.length, 0);
  assert.equal(view.members, undefined, 'the overview no longer lists everyone');
  const people = (await service.request('GET', '/admin/people', betaAdmin)).body;
  assert.deepEqual(
    people.items.map((m: any) => m.id),
    ['beta-admin'],
  );
  const betaCall = (method: string, path: string, body: any) =>
    service.request(method, path, betaAdmin, { ...body, reason: 'Synthetic', password: 'beta-admin-password-123' });
  assert.equal((await betaCall('PUT', '/admin/budgets/user/employee', { capUsd: 1 })).status, 404);
  assert.equal((await betaCall('PUT', `/admin/budgets/team/${demoTeam}`, { capUsd: 1 })).status, 404);
  assert.equal((await betaCall('PUT', '/admin/members/beta-admin/teams', { teamIds: [demoTeam] })).status, 404);
  // A cap in the demo workspace never limits beta.
  await setCap('workspace', 'demo', 0.01);
  await service.c.budget.admit({
    actor: { id: 'beta-admin', workspace: 'beta', tenant: 'demo-org' },
    runId: next('run'),
    attemptId: next(),
    estimateUsd: 1,
    credentialRef: 'acme',
  });
  const mine = (await service.request('GET', '/me/budget', betaAdmin)).body;
  assert.deepEqual(mine.layers, []);
});

// @req INV-11 FR-12
test('a scheduled run stops at its cap per firing, counted over all of its attempts', async () => {
  month(9);
  await resetLayers();
  await service.enableTestModel(admin);
  const created = await service.request('POST', '/runs', employee, {
    mode: 'documents',
    model: 'test',
    preset: 'completeness',
    input: 'Synthetic scheduled work',
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const run = (await service.c.store.get('run', created.body.id, emp))!;
  const schedule = { id: 'schedule-cap', version: 1, fireKey: 'fire-1', catchUp: false, capUsdPerFiring: 0.05 };
  await service.c.store.put('run', { ...run, schedule }, emp);
  // Twice the token bounds at USD 10 per million: each attempt is reserved at USD 0.04.
  const price = { inputPricePerMillion: 10, outputPricePerMillion: 10, credentialRef: 'acme' };
  const attempt = () => ({ id: next(), runId: run.id, inputTokensBound: 1000, outputTokensBound: 1000 });
  const first = attempt();
  await service.c.budget.reserve(first, emp, price);
  await service.c.budget.settle(
    { id: first.id, outcome: 'completed', usage: { input: 1000, output: 1000 } },
    emp,
    price,
  );
  // USD 0.02 spent; another USD 0.04 would pass USD 0.05.
  await assert.rejects(service.c.budget.reserve(attempt(), emp, price), (error: any) => {
    assert.equal(error.statusCode, 402);
    assert.match(error.message, /budget cap per firing/);
    return true;
  });
  const reserved = (await service.c.store.events('demo', run.id)).find(e => e.type === 'budget.reserved');
  assert.ok(reserved!.data.layers.some((l: any) => l.scope === 'firing' && l.capUsd === 0.05));
});

// @req INV-11 FR-12
test('admission, the people list and the administration overview count the same spend in the same period', async () => {
  month(10);
  await resetLayers();
  await setCap('user', 'employee', 1);
  // Settled, held and uncertain spend all count against the cap until reconciled.
  const settled = await admit(emp, 0.4);
  await service.c.budget.settle(
    { id: settled.reservationId, outcome: 'completed', usage: { input: 3, output: 0 } },
    emp,
    {
      inputPricePerMillion: 100000,
      outputPricePerMillion: 0,
    },
  );
  await admit(emp, 0.25);
  const lost = await admit(emp, 0.3);
  await service.c.budget.settle({ id: lost.reservationId, outcome: 'failed' }, emp, {
    inputPricePerMillion: 0,
    outputPricePerMillion: 0,
  });
  // 0.30 settled + 0.25 held + 0.30 uncertain = 0.85 of a 1.00 cap.
  await assert.rejects(admit(emp, 0.2), /monthly AI budget is used up/);
  const person = (await service.request('GET', '/admin/people?query=employee&budget=1', admin)).body.items.find(
    (p: any) => p.id === 'employee',
  );
  const { settledUsd, heldUsd, uncertainUsd } = person.budget;
  assert.ok(Math.abs(settledUsd + heldUsd + uncertainUsd - 0.85) < 1e-9, JSON.stringify(person.budget));
  const overview = (await service.request('GET', '/admin/overview', admin)).body;
  assert.equal(overview.status.budgets, '1 near limit');
  assert.ok(overview.attention.some((a: any) => a.id === 'budget-user'));
});
