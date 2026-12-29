import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TestService } from './harness.ts';
import { demoScope } from '../apps/server/src/store.ts';

// @req M4-5
test('a refused request frees its key for the corrected retry; success and conflicts replay', async () => {
  const service = await TestService.start();
  try {
    const admin = await service.login('admin');
    const employee = await service.login('employee');
    await service.enableTestModel(admin);
    const headers = { 'idempotency-key': 'test-invalid-run-1' };
    const invalid = { mode: 'chat', model: 'test', preset: 'general', input: '' };

    const first = await service.request('POST', '/runs', employee, invalid, headers);
    assert.equal(first.status, 400);
    const stored = (await service.c.store.list('idempotency', demoScope))[0];
    assert.equal(stored.status, 'retryable');
    assert.equal(stored.statusCode, 400);

    // The client fixes its request and retries with the same key: it runs, and is then replayed.
    const fixed = { ...invalid, input: 'Now valid' };
    const created = await service.request('POST', '/runs', employee, fixed, headers);
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const replayed = await service.request('POST', '/runs', employee, fixed, headers);
    assert.equal(replayed.status, 200);
    assert.equal(replayed.body.id, created.body.id);
    assert.equal((await service.c.store.list('run', demoScope)).filter(r => r.id === created.body.id).length, 1);

    // Once a key has produced a result, another body under it is a conflict.
    const different = await service.request('POST', '/runs', employee, { ...fixed, input: 'Other' }, headers);
    assert.equal(different.status, 409);
    assert.match(different.body.error, /different content/);
  } finally {
    await service.close();
  }
});

// @req M5-3 INV-09
test('admin trail shows governance events of others but no private content, and pages', async () => {
  const service = await TestService.start();
  try {
    const admin = await service.login('admin');
    const employee = await service.login('employee');
    await service.enableTestModel(admin);
    const text = Buffer.from('Synthetic private paragraph').toString('base64');
    const extracted = await service.request('POST', '/documents/extract', employee, {
      name: 'private-name.txt',
      rawBase64: text,
    });
    assert.equal(extracted.status, 200);
    assert.equal((await service.request('POST', '/devices', employee, { name: 'Employee laptop' })).status, 200);

    const adminTrail = (await service.request('GET', '/trail', admin)).body;
    const types = adminTrail.map((e: any) => e.type);
    assert.ok(types.includes('policy.updated'));
    assert.ok(types.includes('device.paired'));
    assert.ok(!types.includes('document.extracted'));
    assert.ok(!adminTrail.some((e: any) => e.actorId === 'employee' && e.type === 'auth.login'));
    assert.ok(adminTrail.some((e: any) => e.actorId === 'admin' && e.type === 'auth.login'));
    const foreign = adminTrail.find((e: any) => e.type === 'device.paired');
    assert.equal(foreign.payload, undefined);
    assert.ok(!JSON.stringify(adminTrail).includes('private-name.txt'));
    assert.ok(!JSON.stringify(adminTrail).includes('Employee laptop'));

    const ownTrail = (await service.request('GET', '/trail', employee)).body;
    assert.ok(ownTrail.some((e: any) => e.type === 'document.extracted'));

    const paged: any[] = [];
    let after = 0;
    for (let page = 0; page < 50; page++) {
      const next = (await service.request('GET', `/trail?after=${after}&limit=2`, employee)).body;
      assert.ok(next.length <= 2);
      paged.push(...next);
      if (next.length < 2) break;
      after = next.at(-1).seq;
    }
    assert.deepEqual(
      paged.map(e => e.seq),
      ownTrail.map((e: any) => e.seq),
    );
    assert.equal((await service.request('GET', '/trail?limit=501', employee)).status, 400);
    assert.equal((await service.request('GET', '/trail?limit=0', employee)).status, 400);
    assert.equal((await service.request('GET', '/trail?after=-3', employee)).status, 400);
  } finally {
    await service.close();
  }
});

// @req INV-07 M0-4 INV-13
test('a failed run admission leaves no conversation, content key or run behind', async t => {
  const service = await TestService.start();
  t.after(() => service.close());
  await service.enableTestModel(await service.login('admin'));
  const employee = await service.login('employee');
  const { store } = service.c;
  const event = store.event.bind(store);
  const failure = t.mock.method(store, 'event', async (...args: Parameters<typeof event>) => {
    if (args[1] === 'run.created') throw new Error('Synthetic Trail outage');
    return event(...args);
  });
  const body = { mode: 'chat', model: 'test', preset: 'general', input: 'Synthetic retry' };
  const failed = await service.request('POST', '/runs', employee, body);
  assert.equal(failed.status, 500);
  assert.deepEqual(await store.list('run', demoScope), []);
  assert.deepEqual(await store.list('conversation', demoScope), []);
  assert.equal((await store.pool.query('SELECT 1 FROM content_keys')).rowCount, 0);

  failure.mock.restore();
  const retry = await service.request('POST', '/runs', employee, body);
  assert.equal(retry.status, 200);
  assert.deepEqual(
    (await store.list('conversation', demoScope)).map(c => c.id),
    [retry.body.conversationId],
  );
});

// @req INV-13 M1-1
test('a blank conversation ID cannot create a chat without a content key', async t => {
  const service = await TestService.start();
  t.after(() => service.close());
  await service.enableTestModel(await service.login('admin'));
  const result = await service.request('POST', '/runs', await service.login('employee'), {
    mode: 'chat',
    model: 'test',
    preset: 'general',
    input: 'Synthetic input',
    conversationId: '',
  });
  assert.equal(result.status, 400);
  assert.deepEqual(await service.c.store.list('conversation', demoScope), []);
});
