// Regression tests from the 16 November 2026 code review (server authority and evidence integrity).
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { TestService } from './harness.ts';
import { demoScope } from '../apps/server/src/store.ts';
import { signatureHeader } from '../apps/server/src/webhook-signature.ts';

let service: TestService;
let admin: string;

before(async () => {
  service = await TestService.start();
  admin = await service.login('admin');
});
after(() => service.close());

// @req INV-07 INV-01
test('a write that cannot land because another kind of record holds the id is refused, not recorded as done', async () => {
  const { store } = service.c;
  // Ids share one namespace per workspace: an identity provider may be named `identity`, like the settings record.
  const taken = { id: 'identity', name: 'Synthetic', createdAt: new Date().toISOString(), createdBy: 'admin' };
  await store.put('team', taken, demoScope);
  const before = (await store.events('demo')).length;
  const saved = await service.request('PUT', '/identity/settings', admin, {
    version: 0,
    allowPassword: true,
    breakGlassAdminId: null,
    stepUpRequireMfa: true,
    reason: 'Synthetic settings change',
    password: service.password,
  });
  assert.equal(saved.status, 409, JSON.stringify(saved.body));
  const types = (await store.events('demo', undefined, 0)).slice(before).map(e => e.type);
  assert.ok(!types.includes('identity.settings-changed'), 'the Trail must not claim a change that was not stored');
  assert.equal(await store.get('identity-settings', 'identity', demoScope), undefined);
  // The same record kind still updates in place, and another tenant never overwrites it.
  await store.put('team', { ...taken, name: 'Renamed' }, demoScope);
  assert.equal((await store.get('team', 'identity', demoScope))?.name, 'Renamed');
  await assert.rejects(store.put('team', taken, { workspace: 'demo', tenant: 'other-org' }), /already used/);
});

// @req INV-07 INV-10 INV-13
test('model-shaped event data cannot pose as stored ciphertext and break or falsify later Trail reads', async () => {
  const { store } = service.c;
  await service.enableTestModel(admin);
  const employee = await service.login('employee');
  const created = await service.request('POST', '/runs', employee, {
    mode: 'chat',
    model: 'test',
    preset: 'general',
    input: 'Synthetic question',
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const run = (await store.get('run', created.body.id, demoScope))!;
  const actor = { id: 'employee', workspace: 'demo' };
  // Tool arguments are whatever the model wrote. One names this chat's own key, one a key that does not exist.
  const forged = (cid: string) => ({
    $sealed: 'v1',
    cid,
    ct: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    digest: '0',
  });
  const own = await store.event(
    actor,
    'tool_execution_start',
    { toolName: 't', args: forged(run.conversationId) },
    run.id,
  );
  const none = await store.event(
    actor,
    'tool_execution_start',
    { toolName: 't', args: forged('no-such-chat') },
    run.id,
  );
  const events = await store.events('demo', run.id);
  const read = (seq: number) => events.find(e => e.seq === seq)!;
  assert.deepEqual(JSON.parse(read(own.seq).data.args), forged(run.conversationId));
  assert.deepEqual(JSON.parse(read(none.seq).data.args), forged('no-such-chat'));
  assert.ok(!events.some(e => e.erased), 'nothing was erased, so nothing reads as erased');
  assert.equal((await service.request('GET', '/trail', employee)).status, 200);
  // The same data on a run whose events are not encrypted (no run at all here) is neutralised too.
  const plain = await store.event(actor, 'tool_execution_start', { toolName: 't', args: forged(run.conversationId) });
  const stored = (await store.events('demo', undefined, plain.seq - 1)).find(e => e.seq === plain.seq)!;
  assert.equal(typeof stored.data.args, 'string');
  assert.ok(!stored.erased);
});

// @req M4-5 FR-20
test('the webhook receiver keeps its receipt, so a repeated delivery is answered from it', async () => {
  const { store } = service.c;
  const confirm = { reason: 'Synthetic webhook', password: service.password };
  const created = await service.request('POST', '/webhooks', admin, {
    destination: 'fixture',
    events: ['command.succeeded'],
    ...confirm,
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  await store.event({ id: 'admin', workspace: 'demo' }, 'command.succeeded', { synthetic: true });
  let delivery;
  for (let i = 0; i < 200 && !delivery; i++) {
    const all = await store.list('delivery', demoScope);
    delivery = all.find(d => d.subscriptionId === created.body.id && d.status === 'delivered');
    if (!delivery) await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(delivery, 'the delivery reached the receiver');
  const kept = await store.get('webhook-receipt', delivery.receipt.id, demoScope);
  assert.deepEqual(kept, delivery.receipt, 'the receipt the sender was shown is the one the receiver stored');
  // The same message again, as a retry after a lost response would send it.
  const timestamp = String(Math.floor(Date.now() / 1000));
  const again = await fetch(`http://127.0.0.1:${process.env.PIN_FIXTURE_PORT}/webhook`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'webhook-id': delivery.id,
      'webhook-timestamp': timestamp,
      'webhook-signature': signatureHeader([created.body.secret], delivery.id, timestamp, delivery.body),
      'x-pin-subscription': created.body.id,
    },
    body: delivery.body,
  });
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), delivery.receipt);
});
