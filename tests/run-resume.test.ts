import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createNetServer } from 'node:net';
import { TestService } from './harness.ts';
import { createServer } from '../apps/server/src/index.ts';
import { previousTurn } from '../apps/server/src/run-queries.ts';
import { demoScope } from '../apps/server/src/store.ts';

// Replica B streams text, then crashes; replica A recovers the run and its owner resumes it there.
type Replica = Awaited<ReturnType<typeof createServer>>;
let a: TestService;
let b: Replica;
let admin: string, employee: string, reviewer: string;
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

// @req FR-30 INV-03
test('a crashed run keeps the text it showed; its owner resumes it once, explicitly', async () => {
  const gate = streamThenHang(b.runs, ['Partial ', 'answer']);
  const run = await startRun(b.app, 'Synthetic run that streams, then its replica crashes');
  await until(() => gate.started.has(run.id), 'B started the run');
  await until(async () => (await deltas(run.id)).length > 0, 'the streamed text reached the Trail');
  assert.deepEqual(await deltas(run.id), ['Partial answer'], 'two deltas stored as one flush');

  await b.c.instance.stop();
  await a.c.store.pool.query(`UPDATE instances SET lease_until = now() - interval '1 second' WHERE id=$1`, [
    b.c.instance.id,
  ]);
  await a.recover(false);
  const detail = (await a.request('GET', `/runs/${run.id}`, employee)).body;
  assert.equal(detail.run.status, 'interrupted');
  assert.equal(detail.run.partialOutput, 'Partial answer');
  assert.equal(detail.run.output, '');
  assert.deepEqual(detail.resume, { resumable: true, reason: 'No tool had started', tools: {} });
  const raw = await rawRun(run.id);
  assert.equal(typeof raw.partialOutput, 'object', 'the partial text of a chat is sealed like its output');

  assert.equal((await a.request('POST', `/runs/${run.id}/resume`, reviewer)).status, 403);
  const resumed = await a.request('POST', `/runs/${run.id}/resume`, employee);
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  assert.equal(resumed.body.resumeCount, 1);
  await until(async () => (await status(run.id)) === 'completed', 'the resumed run completed on A');
  const done = (await a.request('GET', `/runs/${run.id}`, employee)).body;
  assert.ok(done.run.output, 'the resumed attempt recorded a complete answer');
  assert.equal(done.run.partialOutput, undefined);
  const event = done.events.find((e: any) => e.type === 'run.resumed');
  assert.equal(event.data.partialOutput, 'Partial answer', 'the earlier text stays in the Trail');
  assert.equal((await a.request('POST', `/runs/${run.id}/resume`, employee)).status, 409, 'only interrupted runs');
  // B was only stalled: its own execution ends late and must not overwrite the run A resumed and completed.
  gate.releaseAll();
  await until(() => !b.runs.isActive(run.id), 'B ended its stale execution');
  const after = (await a.request('GET', `/runs/${run.id}`, employee)).body;
  assert.equal(after.run.status, 'completed');
  assert.equal(after.run.output, done.run.output);
  assert.equal(after.run.error, undefined);
  assert.ok(!after.events.some((e: any) => e.type === 'run.failed'), 'the stale failure is not recorded on the run');
});

// @req FR-30 INV-03 INV-10
test('a run that started a tool without a safe replay class is never resumed', async () => {
  const run = await startRun(a.app, 'Synthetic run from before replay classes');
  await until(async () => (await status(run.id)) === 'completed', 'the run completed');
  const record = (await a.c.store.get('run', run.id, demoScope))!;
  delete record.toolReplay;
  record.status = 'interrupted';
  await a.c.store.put('run', record, demoScope);
  const actor = { id: 'employee', workspace: 'demo', tenant: 'demo-org' };
  await a.c.store.event(actor, 'tool_execution_start', { toolName: 'fixture_lookup' }, run.id);

  const detail = (await a.request('GET', `/runs/${run.id}`, employee)).body;
  assert.equal(detail.resume.resumable, false);
  assert.deepEqual(detail.resume.tools, { fixture_lookup: 'unsafe' });
  const refused = await a.request('POST', `/runs/${run.id}/resume`, employee);
  assert.equal(refused.status, 409);
  assert.match(JSON.stringify(refused.body), /never run again/);
  assert.equal(await status(run.id), 'interrupted');
});

// @req FR-30 INV-13
test('a cached interrupted run cannot resume after another replica erases it', async () => {
  const run = await startRun(a.app, 'Synthetic interrupted run on another replica');
  await until(async () => (await status(run.id)) === 'completed', 'the run completed');
  const record = (await a.c.store.get('run', run.id, demoScope))!;
  await a.c.store.put('run', { ...record, status: 'interrupted' }, demoScope);
  const erased = await b.c.store.contentKeys.destroy(demoScope, record.conversationId, 'user-requested');
  assert.equal(erased.erased, true);
  const refused = await a.request('POST', `/runs/${run.id}/resume`, employee);
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /erased/);
  assert.equal(await status(run.id), 'interrupted');
  const detail = (await a.request('GET', `/runs/${run.id}`, employee)).body;
  assert.equal(detail.resume.resumable, false);
  assert.ok(!detail.events.some((event: any) => event.type === 'run.resumed'));
});

// @req INV-10
test('replay classes are frozen into a run outside its configuration hash', async () => {
  const run = await startRun(a.app, 'Synthetic run for replay classes');
  const record = (await a.c.store.get('run', run.id, demoScope))!;
  assert.deepEqual(record.toolReplay, {});
  assert.equal(record.configManifest.toolReplay, undefined);
  const documents = await a.request('POST', '/runs', employee, {
    mode: 'documents',
    model: 'test',
    preset: 'completeness',
    input: 'Synthetic documents run',
  });
  assert.equal(documents.status, 200, JSON.stringify(documents.body));
  assert.deepEqual(documents.body.toolReplay, { source_search: 'safe' });
});

/** Streams the given deltas through the run's callbacks, then hangs until aborted, as a crashing replica would. */
function streamThenHang(runs: Replica['runs'], text: string[]) {
  const started = new Set<string>();
  const releases: Array<() => void> = [];
  runs.engine = {
    run: async (input: any, callbacks: any) => {
      started.add(input.runId);
      for (const delta of text) await callbacks.onEvent('text_delta', { delta });
      await new Promise<void>((resolve, reject) => {
        releases.push(resolve);
        input.signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
      throw new Error('released');
    },
  };
  return { started, releaseAll: () => releases.forEach(release => release()) };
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

async function deltas(runId: string) {
  const events = await a.c.store.events('demo', runId);
  return events.filter(e => e.type === 'text_delta').map(e => (e.data as any).delta);
}

async function rawRun(runId: string) {
  return (await a.c.store.pool.query(`SELECT data FROM records WHERE kind='run' AND id=$1`, [runId])).rows[0].data;
}

async function until(check: () => boolean | Promise<boolean>, what: string, ms = 5000) {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(25)) if (await check()) return;
  assert.fail('timed out waiting until ' + what);
}

function freePort() {
  return new Promise<number>(resolve => {
    const server = createNetServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolve(typeof address === 'object' && address ? address.port : 0));
    });
  });
}

// @req FR-30 INV-03
test('same-millisecond turns use the displayed order for history and resume', async () => {
  const started = await startRun(a.app, 'Synthetic tie in timestamps');
  await until(async () => (await status(started.id)) === 'completed', 'the run completed');
  const original = (await a.c.store.get('run', started.id, demoScope))!;
  const current = { ...original, id: 'turn-2', createdAt: new Date(Date.parse(original.createdAt) + 1).toISOString() };
  const actor = { ...demoScope, id: original.actorId };
  const predecessor = { ...current, id: 'turn-1' };
  const successor = { ...current, id: 'turn-3' };
  await a.c.store.put('run', predecessor, demoScope);
  await a.c.store.put('run', successor, demoScope);
  await a.c.store.put('run', { ...current, status: 'interrupted' }, demoScope);
  const thread = await a.request('GET', '/conversations/' + original.conversationId, employee);
  assert.deepEqual(
    thread.body.runs.map((r: any) => r.id),
    [original.id, predecessor.id, current.id, successor.id],
  );
  assert.equal((await previousTurn(a.c.store, actor, current))?.id, predecessor.id);
  const resumed = await a.request('POST', '/runs/' + current.id + '/resume', employee);
  assert.equal(resumed.status, 409);
  assert.match(resumed.body.error, /later message/);
});

// @req FR-30 INV-13
test('a concurrent stamp holding the run row cannot block resume while resume holds the Trail', async () => {
  const run = await startRun(a.app, 'Synthetic row in a retention transaction');
  await until(async () => (await status(run.id)) === 'completed', 'the run completed');
  const current = (await a.c.store.get('run', run.id, demoScope))!;
  await a.c.store.put('run', { ...current, status: 'interrupted' }, demoScope);
  await b.c.store.transaction(async tx => {
    await tx.query("SELECT id FROM records WHERE workspace='demo' AND id=$1 FOR UPDATE", [run.id]);
    const response = await Promise.race([
      a.request('POST', '/runs/' + run.id + '/resume', employee),
      sleep(5000).then(() => undefined),
    ]);
    assert.equal(response?.status, 409);
    await b.c.store.lockChain('demo', tx);
  });
  assert.equal(await status(run.id), 'interrupted');
  assert.equal((await a.request('POST', '/runs/' + run.id + '/resume', employee)).status, 200);
  await until(async () => (await status(run.id)) === 'completed', 'resume works after the stamp commits');
});
