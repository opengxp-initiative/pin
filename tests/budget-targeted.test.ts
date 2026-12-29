// Example-based checks for budget.ts: what admission refuses and records, how settling prices usage, when a
// reservation may be reconciled, and how stranded attempts become uncertain. Each test owns its month and runs.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { TestService } from './harness.ts';
import { Budget } from '../apps/server/src/budget.ts';
import { InstanceLease } from '../apps/server/src/instance-lease.ts';

let service: TestService;
let admin: string;
const emp = { id: 'employee', workspace: 'demo', tenant: 'demo-org' };
const adminActor = { id: 'admin', workspace: 'demo', tenant: 'demo-org' };
let sequence = 0;
const next = (prefix = 'target') => `${prefix}-${++sequence}`;
const price = { inputPricePerMillion: 2, outputPricePerMillion: 10, credentialRef: 'acme' };

before(async () => {
  service = await TestService.start();
  admin = await service.login('admin');
});
after(() => service?.close());

const setCap = (scope: string, subject: string, capUsd: number | null) =>
  service.request('PUT', `/admin/budgets/${scope}/${subject}`, admin, {
    capUsd,
    reason: 'Synthetic budget check',
    password: service.password,
  });
const month = (budget: Budget, n: number) => {
  budget.now = () => new Date(Date.UTC(2031, n, 10, 12));
};
const reservation = async (id: string) =>
  (await service.c.store.pool.query('SELECT * FROM reservations WHERE id=$1', [id])).rows[0];
const eventsOf = async (runId: string) => (await service.c.store.events('demo', runId)).map(e => [e.type, e.data]);
const admit = (budget: Budget, estimateUsd: number, extra: Record<string, unknown> = {}) =>
  budget.admit({ actor: emp, runId: next('run'), attemptId: next(), estimateUsd, credentialRef: 'acme', ...extra });

// @req INV-11
test('an estimate that is not a positive finite amount is refused before anything is recorded', async () => {
  const { budget } = service.c;
  month(budget, 0);
  for (const estimateUsd of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const attemptId = next();
    await assert.rejects(
      budget.admit({ actor: emp, runId: next('run'), attemptId, estimateUsd, credentialRef: 'acme' }),
      (e: any) => e.statusCode === 402 && /Cumulative dispatch budget exhausted/.test(e.message),
    );
    assert.equal(await reservation(attemptId), undefined);
  }
});

// @req INV-11 FR-12
test('admission records one held reservation with its purpose, credential, holder and layers, and a Trail event', async () => {
  const { budget } = service.c;
  month(budget, 1);
  await setCap('user', 'employee', 2);
  const runId = next('run');
  const admitted = await budget.admit({
    actor: emp,
    runId,
    attemptId: `${runId}-a`,
    estimateUsd: 0.5,
    credentialRef: 'acme',
    purpose: 'schedule',
    scheduleId: 'sched-1',
  });
  assert.deepEqual(admitted, {
    reservationId: `${runId}-a`,
    reservedUsd: 0.5,
    layers: [{ scope: 'user', subjectId: 'employee', capUsd: 2, remainingUsd: 1.5 }],
  });
  const row = await reservation(`${runId}-a`);
  assert.equal(row.status, 'held');
  assert.equal(Number(row.amount), 0.5);
  assert.deepEqual(
    [row.run_id, row.actor_id, row.credential, row.purpose, row.schedule_id, row.held_by, row.team_id],
    [runId, 'employee', 'acme', 'schedule', 'sched-1', service.c.instance.id, null],
  );
  assert.equal(row.created_at.toISOString(), budget.now().toISOString());
  assert.deepEqual(row.data, { id: `${runId}-a`, runId, estimateUsd: 0.5 });
  assert.equal(row.layers[0].scope, 'user');
  assert.equal(row.layers[0].periodStart, '2031-02-01T00:00:00.000Z');
  const [[type, data]] = await eventsOf(runId);
  assert.equal(type, 'budget.reserved');
  assert.equal(data.amount, 0.5);
  assert.equal(data.purpose, 'schedule');
  // Defaults: an interactive attempt on the shared demo key.
  const plain = next('run');
  await budget.admit({ actor: emp, runId: plain, attemptId: `${plain}-a`, estimateUsd: 0.01 });
  const demo = await reservation(`${plain}-a`);
  assert.deepEqual([demo.credential, demo.purpose, demo.schedule_id], ['demo', 'interactive', null]);
  await budget.settle({ id: `${plain}-a`, outcome: 'completed', usage: { input: 0, output: 0 } }, emp, price);
  await setCap('user', 'employee', null);
});

// @req INV-11
test('one run holds one paid attempt; the demo key serves one at a time; other routes are independent', async () => {
  const { budget } = service.c;
  month(budget, 2);
  const runId = next('run');
  await budget.admit({ actor: emp, runId, attemptId: next(), estimateUsd: 0.1, credentialRef: 'acme' });
  await assert.rejects(
    budget.admit({ actor: emp, runId, attemptId: next(), estimateUsd: 0.1, credentialRef: 'acme' }),
    (e: any) => e.statusCode === 409 && /active or interrupted/.test(e.message),
  );
  const demoAttempt = next();
  await budget.admit({
    actor: emp,
    runId: next('run'),
    attemptId: demoAttempt,
    estimateUsd: 0.1,
    credentialRef: 'deepseek',
  });
  await assert.rejects(
    budget.admit({ actor: emp, runId: next('run'), attemptId: next(), estimateUsd: 0.1 }),
    /active or interrupted/,
  );
  await admit(budget, 0.1); // another company route is not blocked by the demo key
  await budget.settle({ id: demoAttempt, outcome: 'completed', usage: { input: 0, output: 0 } }, emp, price);
  await budget
    .admit({ actor: emp, runId: next('run'), attemptId: next('demo'), estimateUsd: 0.01 })
    .then(a =>
      budget.settle({ id: a.reservationId, outcome: 'completed', usage: { input: 0, output: 0 } }, emp, price),
    );
});

// @req INV-11 FR-12
test('settling prices input, cache and output tokens; anything else leaves the attempt uncertain', async () => {
  const { budget } = service.c;
  month(budget, 3);
  const priced = await admit(budget, 1);
  await budget.settle(
    {
      id: priced.reservationId,
      outcome: 'completed',
      usage: { input: 100_000, cacheRead: 50_000, cacheWrite: 50_000, output: 20_000 },
    },
    emp,
    price,
  );
  const settled = await reservation(priced.reservationId);
  assert.equal(settled.status, 'settled');
  assert.equal(Number(settled.actual), (200_000 * 2 + 20_000 * 10) / 1e6);
  assert.equal(settled.data.usage.output, 20_000);
  const [, settledEvent] = (await eventsOf(settled.run_id)).find(([type]) => type === 'budget.settled')!;
  assert.equal(settledEvent.actual, 0.6);

  for (const result of [
    { outcome: 'failed', usage: { input: 1, output: 1 } },
    { outcome: 'completed' },
    { outcome: 'completed', usage: { input: 'many', output: 1 } },
    { outcome: 'completed', usage: { input: -1_000_000, output: 0 } },
  ]) {
    const attempt = await admit(budget, 0.1);
    await budget.settle({ id: attempt.reservationId, ...result }, emp, price);
    const row = await reservation(attempt.reservationId);
    assert.deepEqual([row.status, row.actual], ['uncertain', null], JSON.stringify(result));
    const types = (await eventsOf(row.run_id)).map(([type]) => type);
    assert.ok(types.includes('budget.uncertain'), JSON.stringify(result));
  }
  await assert.rejects(
    budget.settle({ id: 'no-such-attempt', outcome: 'completed' }, emp, price),
    /Missing admission reservation/,
  );
});

// @req INV-11 M1-5
test('a late result never overwrites a reconciliation; it is kept as its own Trail event', async () => {
  const { budget } = service.c;
  month(budget, 4);
  const attempt = await admit(budget, 0.4);
  await budget.settle({ id: attempt.reservationId, outcome: 'timeout' }, emp, price);
  const reconciled = await budget.reconcile(
    attempt.reservationId,
    { actualUsd: 0.25, basis: 'provider dashboard', reason: 'Synthetic' },
    adminActor,
    () => false,
  );
  assert.equal(reconciled.status, 'reconciled');
  assert.deepEqual([reconciled.reservedUsd, reconciled.actualUsd, reconciled.reconciliation.by], [0.4, 0.25, 'admin']);
  await budget.settle(
    { id: attempt.reservationId, outcome: 'completed', usage: { input: 1_000_000, output: 0 } },
    emp,
    price,
  );
  const row = await reservation(attempt.reservationId);
  assert.deepEqual([row.status, Number(row.actual)], ['reconciled', 0.25]);
  assert.equal(row.data.reconciliation.basis, 'provider dashboard');
  const events = await eventsOf(row.run_id);
  const late = events.find(([type]) => type === 'budget.late-result')![1];
  assert.deepEqual(late, { attemptId: attempt.reservationId, actual: 2, keptStatus: 'reconciled' });
  const reconciledEvent = events.find(([type]) => type === 'budget.reconciled')![1];
  assert.deepEqual([reconciledEvent.previousStatus, reconciledEvent.reservedUsd], ['uncertain', 0.4]);
});

// @req INV-11 M1-5
test('only an uncertain or stranded reservation of this workspace can be reconciled', async () => {
  const { budget } = service.c;
  month(budget, 5);
  const input = { actualUsd: 0.1, basis: 'invoice', reason: 'Synthetic' };
  await assert.rejects(
    budget.reconcile('missing', input, adminActor, () => false),
    (e: any) => e.statusCode === 404,
  );
  const live = await admit(budget, 0.2);
  // Held by this live instance and still running here: not reconcilable.
  await assert.rejects(
    budget.reconcile(live.reservationId, input, adminActor, () => true),
    (e: any) => e.statusCode === 409 && /uncertain or interrupted/.test(e.message),
  );
  await assert.rejects(
    budget.reconcile(live.reservationId, input, { ...adminActor, workspace: 'other' }, () => false),
    (e: any) => e.statusCode === 404,
  );
  // Held here but the run is no longer active on this instance: stranded, so reconcilable.
  const stranded = await budget.reconcile(live.reservationId, input, adminActor, () => false);
  assert.equal(stranded.status, 'reconciled');
  const settled = await admit(budget, 0.2);
  await budget.settle({ id: settled.reservationId, outcome: 'completed', usage: { input: 0, output: 0 } }, emp, price);
  await assert.rejects(
    budget.reconcile(settled.reservationId, input, adminActor, () => false),
    (e: any) => /uncertain or interrupted/.test(e.message),
  );
});

// @req INV-11
test('an instance whose lease ran out admits nothing, and its held attempts become uncertain', async () => {
  const lease = new InstanceLease(service.c.store.pool, 60_000);
  await lease.register();
  const budget = new Budget(service.c.store, lease);
  month(budget, 6);
  const held = await admit(budget, 0.3);
  assert.equal((await reservation(held.reservationId)).held_by, lease.id);
  await budget.markStrandedUncertain();
  assert.equal((await reservation(held.reservationId)).status, 'held', 'a live holder keeps its reservation');
  await service.c.store.pool.query(`UPDATE instances SET lease_until = now() - interval '1 second' WHERE id=$1`, [
    lease.id,
  ]);
  await assert.rejects(admit(budget, 0.1), (e: any) => e.statusCode === 503 && /lost its lease/.test(e.message));
  await budget.markStrandedUncertain(false);
  const row = await reservation(held.reservationId);
  assert.equal(row.status, 'uncertain');
  const [, event] = (await eventsOf(row.run_id)).find(([type]) => type === 'budget.uncertain')!;
  assert.equal(event.amount, 0.3);
  assert.match(event.reason, /lost its lease/);
});

// @req INV-11
test('attempts without a holder are left to startup recovery, not to the periodic sweep', async () => {
  const budget = new Budget(service.c.store);
  month(budget, 7);
  const unheld = await admit(budget, 0.2);
  assert.equal((await reservation(unheld.reservationId)).held_by, null);
  await budget.markStrandedUncertain(false);
  assert.equal((await reservation(unheld.reservationId)).status, 'held');
  await budget.markStrandedUncertain(true);
  assert.equal((await reservation(unheld.reservationId)).status, 'uncertain');
});

// @req FR-12
test('the send-time precheck refuses a used-up layer but ignores the demo credential ceiling', async () => {
  const { budget } = service.c;
  month(budget, 8);
  await setCap('user', 'employee', 0.5);
  await budget.precheck(emp, 'acme');
  const spent = await admit(budget, 0.5);
  await budget.settle({ id: spent.reservationId, outcome: 'completed', usage: { input: 250_000, output: 0 } }, emp, {
    ...price,
  });
  await assert.rejects(
    budget.precheck(emp, 'acme'),
    (e: any) => e.statusCode === 402 && /Your monthly/.test(e.message),
  );
  await setCap('user', 'employee', null);
  await budget.precheck(emp); // the demo key's own ceiling is left to admission
});

// @req INV-11 FR-12
test('reserve prices an attempt at twice its token bounds and marks scheduled work', async () => {
  const { budget } = service.c;
  month(budget, 9);
  const attempt = (runId: string) => ({
    id: `${runId}-a`,
    runId,
    inputTokensBound: 100_000,
    outputTokensBound: 10_000,
  });
  const scheduled = attempt(next('run'));
  await budget.reserve(scheduled, emp, price, { scheduleId: 'sched-9', purpose: 'schedule' });
  const row = await reservation(scheduled.id);
  assert.equal(Number(row.amount), ((100_000 * 2 + 10_000 * 10) / 1e6) * 2);
  assert.deepEqual([row.purpose, row.schedule_id, row.credential], ['schedule', 'sched-9', 'acme']);
  assert.equal(row.data.inputTokensBound, 100_000);
  const qualification = attempt(next('run'));
  await budget.reserve(qualification, emp, price, { purpose: 'qualification' });
  assert.deepEqual((await reservation(qualification.id)).purpose, 'qualification');
  // Without options the run decides: a run started by a schedule is scheduled work, any other is interactive.
  const token = await service.login('employee');
  await service.enableTestModel(admin);
  const created = await service.request('POST', '/runs', token, {
    mode: 'chat',
    model: 'test',
    preset: 'general',
    input: 'Synthetic budget check',
  });
  const run = (await service.c.store.get('run', created.body.id, emp as never))!;
  const interactive = attempt(run.id);
  await budget.reserve(interactive, emp, price);
  assert.deepEqual(
    [(await reservation(interactive.id)).purpose, (await reservation(interactive.id)).schedule_id],
    ['interactive', null],
  );
  const scheduledRun = { ...run, id: next('run'), scheduleId: 'sched-run' };
  await service.c.store.put('run', scheduledRun, emp as never);
  const fromSchedule = attempt(scheduledRun.id);
  await budget.reserve(fromSchedule, emp, price);
  const row2 = await reservation(fromSchedule.id);
  assert.deepEqual([row2.purpose, row2.schedule_id], ['schedule', 'sched-run']);
});
