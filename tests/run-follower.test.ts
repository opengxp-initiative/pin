// followRun is the one reader behind the event stream and the OpenAI-compatible gateway. It reads in batches of 500;
// a run that stored more must still be delivered whole, even when its terminal status is seen on the first read.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TestService } from './harness.ts';
import { followRun } from '../apps/server/src/run-follower.ts';
import { demoScope, type RecordData } from '../apps/server/src/store.ts';

const EXTRA = 1200;

// @req M1-1 M1-7
test('a finished run with more than one batch of events is followed to its last event, each once', async () => {
  const service = await TestService.start();
  try {
    const admin = await service.login('admin');
    const employee = await service.login('employee');
    await service.enableTestModel(admin);
    const runId = await completedChat(service, employee);
    const actor = { id: 'follower-test', ...demoScope };
    for (let i = 0; i < EXTRA; i++) await service.c.store.event(actor, 'text_delta', { delta: 'x' }, runId);
    const stored = await service.c.store.events(demoScope.workspace, runId);
    assert.ok(stored.length > EXTRA, `only ${stored.length} events stored`);

    const delivered: RecordData[] = [];
    const ended = await followRun(service.c, { id: runId, workspace: demoScope.workspace }, 0, {
      recheck: async () => undefined,
      pollMs: 10,
      maxMs: 20_000,
      onEvents: events => void delivered.push(...events),
    });

    assert.equal(ended?.status, 'completed');
    assert.deepEqual(
      delivered.map(event => event.seq),
      stored.map(event => event.seq),
    );
  } finally {
    await service.close();
  }
});

async function completedChat(service: TestService, token: string) {
  const created = await service.request('POST', '/runs', token, {
    mode: 'chat',
    model: 'test',
    preset: 'general',
    input: 'Synthetic follower check',
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  for (let i = 0; i < 100; i++) {
    const { run } = (await service.request('GET', '/runs/' + created.body.id, token)).body;
    if (run.status === 'completed') return run.id as string;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('Chat run did not complete');
}
