import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer as createNetServer } from 'node:net';
import { TestService } from './harness.ts';
import { createServer } from '../apps/server/src/index.ts';
import { ScheduleWorker } from '../apps/server/src/schedule-worker.ts';
import { demoScope } from '../apps/server/src/store.ts';

// Two Pin instances on one database, as two app replicas would be.
type Replica = Awaited<ReturnType<typeof createServer>>;
let a: TestService;
let b: Replica;
let admin: string, employee: string, reviewer: string;
const price = { inputPricePerMillion: 0.3, outputPricePerMillion: 1.2 };
const actor = { id: 'employee', workspace: 'demo', tenant: 'demo-org' };
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

before(async () => {
  a = await TestService.start();
  b = await startReplica();
  [admin, employee, reviewer] = await Promise.all(['admin', 'employee', 'reviewer'].map(u => a.login(u)));
  await a.enableTestModel(admin);
});
after(async () => {
  await b.app.close();
  await a.close();
});

// @req FR-30 INV-06 INV-11
test('a replica restarting does not touch a long run, command or reservation another live replica holds', async () => {
  const gate = holdRuns(a.runs);
  const run = await startRun(a.app, 'Long synthetic run on replica A');
  await until(() => gate.started.has(run.id), 'A started the run');
  await a.c.budget.reserve(
    { id: 'a-attempt', runId: run.id, inputTokensBound: 1000, outputTokensBound: 0 },
    actor,
    price,
  );
  await putCommand('a-command', a.c.instance.id);

  // B stops cleanly (release + recovery), a new B starts (startup recovery) and also sweeps.
  await b.app.close();
  b = await startReplica();
  await b.recover(false);

  assert.equal(await status(run.id), 'running');
  assert.equal(await reservation('a-attempt'), 'held');
  assert.equal((await a.c.store.get('command', 'a-command', demoScope))?.status, 'executing');
  // An administrator on B cannot reconcile an attempt that is still live on A.
  const reconcile = await b.app.inject({
    method: 'POST',
    url: '/api/v1/budget/reservations/a-attempt/reconcile',
    headers: { authorization: 'Bearer ' + admin },
    payload: { actualUsd: 0, basis: 'Synthetic check', reason: 'Attempt still live elsewhere', password: a.password },
  });
  assert.equal(reconcile.statusCode, 409, reconcile.body);
  gate.release(run.id);
  await until(async () => (await status(run.id)) === 'completed', 'the run on A completed');
  const types = (await a.c.store.events('demo', run.id)).map(e => e.type);
  assert.ok(!types.includes('run.interrupted'));
  await a.c.budget.settle({ id: 'a-attempt', outcome: 'completed', usage: { input: 10, output: 5 } }, actor, price);
});

// @req FR-30 INV-06 INV-11
test('a crashed replica: its run is interrupted, its reservation and command become uncertain, nothing is redone', async () => {
  const gate = holdRuns(b.runs);
  const run = await startRun(b.app, 'Synthetic run on a replica that will crash');
  await until(() => gate.started.has(run.id), 'B started the run');
  const attempt = { id: 'b-attempt', runId: run.id, inputTokensBound: 1000, outputTokensBound: 0 };
  await b.c.budget.reserve(attempt, actor, price);
  await putCommand('b-command', b.c.instance.id);

  // A live lease is left alone.
  await a.recover(false);
  assert.equal(await status(run.id), 'running');

  // B's process hangs past its lease: no heartbeat, then A's sweep recovers its work.
  await b.c.instance.stop();
  await expireLease(b.c.instance.id);
  await a.recover(false);
  assert.equal(await status(run.id), 'interrupted');
  assert.equal(await reservation('b-attempt'), 'uncertain');
  assert.equal((await a.c.store.get('command', 'b-command', demoScope))?.status, 'uncertain');
  assert.equal((await a.c.store.get('proposal', 'replica-proposal', demoScope))?.status, 'uncertain');
  const types = (await a.c.store.events('demo', run.id)).map(e => e.type);
  assert.ok(types.includes('run.interrupted') && types.includes('budget.uncertain'));
  const budget = (await a.request('GET', '/budget', admin)).body;
  assert.ok(budget.uncertainUsd > 0, 'the uncertain reservation still counts against the budget');

  // The stalled replica wakes up: it may not dispatch a paid attempt, and its late result does not revive the run.
  await assert.rejects(
    b.c.budget.reserve({ ...attempt, id: 'b-late', runId: 'other-run' }, actor, price),
    /lost its lease/,
  );
  gate.release(run.id);
  await until(() => !b.runs.isActive(run.id), 'B finished its local execution');
  assert.equal(await status(run.id), 'interrupted');
  assert.equal(await b.c.instance.renew(), false, 'an expired lease is never renewed');
  assert.equal(await reservation('b-late'), undefined);
  // The crashed replica is replaced; its restart leaves the recovered records as they are.
  await b.app.close();
  b = await startReplica();
  assert.equal(await status(run.id), 'interrupted');
  assert.equal(await reservation('b-attempt'), 'uncertain');
});

// @req FR-30 INV-01
test('cancel on replica A aborts the run executing on replica B, and only the run owner may cancel', async () => {
  const gate = holdRuns(b.runs);
  const run = await startRun(b.app, 'Synthetic run to cancel from the other replica');
  await until(() => gate.started.has(run.id), 'B started the run');

  assert.equal((await a.request('POST', `/runs/${run.id}/cancel`, reviewer)).status, 403);
  assert.equal(await status(run.id), 'running');
  const cancelled = await a.request('POST', `/runs/${run.id}/cancel`, employee);
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.status, 'cancelled');
  assert.ok(!a.runs.isActive(run.id), 'A never held the run');

  // B observes the cancellation on its heartbeat and aborts the engine before any model attempt.
  await until(() => gate.aborted.has(run.id), 'B aborted the engine', 10_000);
  await until(() => !b.runs.isActive(run.id), 'B finished its local execution');
  assert.equal(await status(run.id), 'cancelled');
  const types = (await a.c.store.events('demo', run.id)).map(e => e.type);
  assert.ok(!types.includes('model.attempt'), 'no model attempt after the cancel');
  assert.equal((await a.request('POST', `/runs/${run.id}/cancel`, employee)).status, 409);
});

// @req FR-30 INV-06 INV-11
test('schedule firings claimed by a live replica survive another replica’s recovery', async () => {
  const live = firing('live', a.c.instance.id);
  const dead = firing('dead', randomUUID());
  const unheld = firing('unheld');
  for (const record of [live, dead, unheld]) await a.c.store.put('schedule-firing', record, demoScope);
  const worker = new ScheduleWorker(b.c, b.runs);
  const outcome = async (id: string) => (await a.c.store.get('schedule-firing', id, demoScope))?.outcome;

  await worker.recover(false);
  assert.equal(await outcome(live.id), 'claimed');
  assert.equal(await outcome(dead.id), 'interrupted');
  assert.equal(await outcome(unheld.id), 'claimed', 'a sweep leaves work from before instance leases');

  await worker.recover(true);
  assert.equal(await outcome(live.id), 'claimed');
  assert.equal(await outcome(unheld.id), 'interrupted', 'startup recovery closes it');
});

/** Holds every run in the engine until released, so a run stays `running` on its replica. */
function holdRuns(runs: Replica['runs']) {
  const engine = runs.engine;
  const releases = new Map<string, () => void>();
  const started = new Set<string>();
  const aborted = new Set<string>();
  runs.engine = {
    run: async (input: any, callbacks: any) => {
      started.add(input.runId);
      await new Promise<void>((resolve, reject) => {
        releases.set(input.runId, resolve);
        input.signal.addEventListener('abort', () => {
          aborted.add(input.runId);
          reject(new Error('aborted'));
        });
      });
      return engine.run(input, callbacks);
    },
  };
  return { started, aborted, release: (runId: string) => releases.get(runId)!() };
}

async function startReplica() {
  process.env.PIN_FIXTURE_PORT = String(await freePort());
  return createServer();
}

async function startRun(app: Replica['app'], input: string) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/runs',
    headers: { authorization: 'Bearer ' + employee },
    payload: { mode: 'chat', model: 'test', preset: 'general', input },
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.json();
}

const status = async (runId: string) => (await a.c.store.get('run', runId, demoScope))?.status;

async function reservation(id: string) {
  return (await a.c.store.pool.query('SELECT status FROM reservations WHERE id=$1', [id])).rows[0]?.status;
}

async function expireLease(id: string) {
  await a.c.store.pool.query(`UPDATE instances SET lease_until = now() - interval '1 second' WHERE id=$1`, [id]);
}

async function until(check: () => boolean | Promise<boolean>, what: string, ms = 5000) {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(25)) if (await check()) return;
  assert.fail('timed out waiting until ' + what);
}

/** An executing command held by `heldBy`, for a synthetic proposal. */
async function putCommand(id: string, heldBy: string) {
  await putProposal();
  const record = { id, runId: 'replica-run', proposalId: 'replica-proposal', workspace: 'demo', status: 'executing' };
  await a.c.store.put('command', { ...record, heldBy }, demoScope);
}

function putProposal() {
  return a.c.store.put(
    'proposal',
    {
      id: 'replica-proposal',
      kind: 'fixture',
      content: 'Synthetic content',
      destination: 'SYN-001',
      sourceIds: [],
      destinationDigest: null,
      destinationText: '',
      destinationArtifactDigest: null,
      runId: 'replica-run',
      workspace: 'demo',
      actorId: 'employee',
      digest: 'a'.repeat(64),
      sourceDigests: [],
      sourcePaths: [],
      policyVersion: 1,
      status: 'executing',
      createdAt: new Date().toISOString(),
    },
    demoScope,
  );
}

function firing(name: string, heldBy?: string) {
  const fireTime = new Date(Date.UTC(2026, 9, 4, 9, 0)).toISOString();
  return {
    id: `replica-${name}:${fireTime}`,
    scheduleId: `replica-${name}`,
    version: 1,
    workspace: 'demo',
    fireTime,
    outcome: 'claimed',
    catchUp: false,
    settled: false,
    claimedAt: Date.now(),
    ...(heldBy && { heldBy }),
  };
}

function freePort() {
  return new Promise<number>((resolve, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolve(typeof address === 'object' && address ? address.port : 0));
    });
  });
}
