import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PinClient } from '@pin/sdk';
import { TestService } from './harness.ts';
import { demoScope } from '../apps/server/src/store.ts';

interface Message {
  id?: string;
  event: string;
  data: any;
}

function baseUrl(service: TestService) {
  const address = service.app.server.address();
  return `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
}

function openStream(
  service: TestService,
  runId: string,
  token: string,
  init: { query?: string; headers?: Record<string, string> } = {},
) {
  return fetch(`${baseUrl(service)}/api/v1/runs/${runId}/events/stream${init.query ?? ''}`, {
    headers: { authorization: 'Bearer ' + token, ...init.headers },
    signal: AbortSignal.timeout(20000),
  });
}

function parseMessages(text: string): Message[] {
  return text
    .split('\n\n')
    .filter(block => /^(id|event|data):/m.test(block))
    .map(block => {
      const field = (name: string) => block.match(new RegExp(`^${name}: (.*)$`, 'm'))?.[1];
      return { id: field('id'), event: field('event')!, data: JSON.parse(field('data')!) };
    });
}

async function completedChat(service: TestService, token: string) {
  const created = await service.request('POST', '/runs', token, {
    mode: 'chat',
    model: 'test',
    preset: 'general',
    input: 'Synthetic stream check',
  });
  assert.equal(created.status, 200);
  for (let i = 0; i < 100; i++) {
    const { run } = (await service.request('GET', '/runs/' + created.body.id, token)).body;
    if (run.status === 'completed') return run.id as string;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('Chat run did not complete');
}

async function holdRunning(service: TestService, runId: string) {
  const run = (await service.c.store.get('run', runId, demoScope))!;
  run.status = 'running';
  await service.c.store.put('run', run, demoScope);
}

// @req M1-1
test('stream delivers all events, closes at terminal status and resumes without duplicates', async () => {
  const service = await TestService.start();
  try {
    const admin = await service.login('admin');
    const employee = await service.login('employee');
    await service.enableTestModel(admin);
    const runId = await completedChat(service, employee);
    const stored = (await service.request('GET', `/runs/${runId}/events`, employee)).body;

    const response = await openStream(service, runId, employee);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type')!, /^text\/event-stream/);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-accel-buffering'), 'no');
    const messages = parseMessages(await response.text());
    assert.deepEqual(
      messages.map(m => Number(m.id)),
      stored.map((e: any) => e.seq),
    );
    assert.deepEqual(
      messages.map(m => m.event),
      stored.map((e: any) => e.type),
    );
    assert.ok(messages.some(m => m.event === 'run.completed'));

    const middle = stored[Math.floor(stored.length / 2)].seq;
    const expected = stored.filter((e: any) => e.seq > middle).map((e: any) => e.seq);
    const byHeader = await openStream(service, runId, employee, { headers: { 'last-event-id': String(middle) } });
    assert.deepEqual(
      parseMessages(await byHeader.text()).map(m => Number(m.id)),
      expected,
    );
    // The header wins over the query cursor.
    const both = await openStream(service, runId, employee, {
      query: '?after=0',
      headers: { 'last-event-id': String(middle) },
    });
    assert.deepEqual(
      parseMessages(await both.text()).map(m => Number(m.id)),
      expected,
    );
    const byQuery = await openStream(service, runId, employee, { query: `?after=${middle}` });
    assert.deepEqual(
      parseMessages(await byQuery.text()).map(m => Number(m.id)),
      expected,
    );
    assert.equal((await openStream(service, runId, employee, { query: '?after=-1' })).status, 400);

    const client = new PinClient(baseUrl(service), employee);
    const seen: number[] = [];
    for await (const event of client.streamRunEvents(runId, { after: middle })) seen.push(event.seq);
    assert.deepEqual(seen, expected);
  } finally {
    await service.close();
  }
});

// @req INV-01 M0-1
test('stream enforces run access and rejects missing credentials', async () => {
  const service = await TestService.start();
  try {
    const admin = await service.login('admin');
    const employee = await service.login('employee');
    const reviewer = await service.login('reviewer');
    await service.enableTestModel(admin);
    const runId = await completedChat(service, employee);
    assert.equal((await openStream(service, runId, admin)).status, 403);
    assert.equal((await openStream(service, runId, reviewer)).status, 403);
    assert.equal((await openStream(service, 'missing-run', employee)).status, 404);
    const anonymous = await fetch(`${baseUrl(service)}/api/v1/runs/${runId}/events/stream`);
    assert.equal(anonymous.status, 401);
  } finally {
    await service.close();
  }
});

// @req INV-01 INV-09
test('the stream opens exactly the runs the run detail opens', async () => {
  const service = await TestService.start();
  try {
    const admin = await service.login('admin');
    const employee = await service.login('employee');
    const reviewer = await service.login('reviewer');
    await service.enableTestModel(admin);
    const chat = await completedChat(service, employee);
    const documents = await service.request('POST', '/runs', employee, {
      mode: 'documents',
      preset: 'completeness',
      input: 'Synthetic controlled run',
    });
    assert.equal(documents.status, 200, JSON.stringify(documents.body));
    assert.deepEqual(documents.body.reviewers, ['reviewer', 'admin']);
    // The owner opens both; assigned reviewers open the controlled run; a role alone never opens a chat.
    const expected: [string, string, number][] = [
      [chat, employee, 200],
      [chat, reviewer, 403],
      [chat, admin, 403],
      [documents.body.id, employee, 200],
      [documents.body.id, reviewer, 200],
      [documents.body.id, admin, 200],
    ];
    for (const [runId, token, status] of expected) {
      assert.equal((await service.request('GET', `/runs/${runId}`, token)).status, status);
      const stream = await openStream(service, runId, token);
      assert.equal(stream.status, status);
      await stream.body?.cancel();
    }
  } finally {
    await service.close();
  }
});

// @req M3-3 INV-09
test('stream caps concurrency, logs one inspection and ends when the credential is revoked', async () => {
  const service = await TestService.start();
  try {
    const admin = await service.login('admin');
    const employee = await service.login('employee');
    const reviewer = await service.login('reviewer');
    await service.enableTestModel(admin);
    const created = await service.request('POST', '/runs', employee, {
      mode: 'documents',
      model: 'test',
      preset: 'completeness',
      input: 'Synthetic review stream',
    });
    assert.ok(created.body.reviewers.includes('reviewer'));
    await holdRunning(service, created.body.id);

    const streams = await Promise.all([1, 2, 3, 4].map(() => openStream(service, created.body.id, reviewer)));
    streams.forEach(stream => assert.equal(stream.status, 200));
    assert.equal((await openStream(service, created.body.id, reviewer)).status, 429);

    const finals = streams.map(stream => stream.text());
    const { digest } = await import('../apps/server/src/store.ts');
    const credentialId = digest(reviewer);
    const credential = (await service.c.store.get('credential', credentialId, demoScope))!;
    await service.c.store.put('credential', { ...credential, revoked: true }, demoScope);

    for (const text of await Promise.all(finals)) {
      const last = parseMessages(text).at(-1)!;
      assert.equal(last.event, 'error');
      assert.equal(last.data.code, 'PIN_401');
    }
    // Five connection attempts passed access checks (one was refused at the cap); rechecks never re-log.
    const events = await service.c.store.events('demo', created.body.id);
    assert.equal(events.filter(e => e.type === 'run.inspected').length, 5);
  } finally {
    await service.close();
  }
});
