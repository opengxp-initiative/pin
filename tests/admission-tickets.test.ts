// The server issues one signed admission ticket per admitted attempt, after the budget reservation
// (docs/architecture/admission-tickets.md). The receiving end verifies it with the server's public key.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { NonceCache, fakeCompletions, verifyTicket } from '@pin/runtime-pi/testing';
import { TestService } from './harness.ts';
import { untilTerminal } from './workspace-support.ts';

let service: TestService;
let tokens: Record<string, string>;
let fake: Awaited<ReturnType<typeof fakeCompletions>>;

before(async () => {
  service = await TestService.start();
  tokens = {
    admin: await service.login('admin'),
    employee: await service.login('employee'),
    reviewer: await service.login('reviewer'),
  };
  await service.enableTestModel(tokens.admin);
  fake = await fakeCompletions([
    { text: 'Synthetic priced answer.', usage: { prompt_tokens: 30, completion_tokens: 5 } },
  ]);
});
after(async () => {
  await fake?.close();
  await service.close();
});

const call = (method: string, path: string, who: string, body?: unknown) =>
  service.request(method, path, tokens[who], body);
const keys = () => new Map([[service.c.tickets.keyId, service.c.tickets.signer.publicKey]]);

/** A priced company-private route on the loopback fake, so dispatch is reserved in the budget ledger. */
async function registerPriced() {
  const proposed = await call('POST', '/models', 'admin', {
    route: 'priced',
    label: 'Priced synthetic',
    modelId: 'synthetic-priced',
    endpoint: fake.endpoint,
    location: 'company-private',
    trust: 'operator-attested',
    provenanceKind: 'mutable-alias',
    provenance: 'Loopback stand-in that verifies admission tickets',
    dataLocation: 'Test host loopback',
    inputPricePerMillion: 1,
    outputPricePerMillion: 2,
    maxOutputTokens: 512,
    reason: 'Ticket test route',
    password: service.password,
  });
  assert.equal(proposed.status, 200, JSON.stringify(proposed.body));
  const approved = await call('POST', '/models/priced/decision', 'reviewer', {
    decision: 'approve',
    expectedVersion: 1,
    reason: 'Checked synthetic route',
    password: service.password,
  });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  const policy = (await call('GET', '/policy', 'admin')).body;
  policy.models.push('priced');
  const put = await call('PUT', '/policy', 'admin', { ...policy, reason: 'Ticket test', password: service.password });
  assert.equal(put.status, 200, JSON.stringify(put.body));
}

// @req INV-11 INV-12 INV-08
test('a priced dispatch carries a ticket naming its persisted reservation, frozen cap and destination', async () => {
  await registerPriced();
  const created = await call('POST', '/runs', 'employee', {
    mode: 'chat',
    preset: 'general',
    model: 'priced',
    input: 'Synthetic ticket question',
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const done = await untilTerminal(service, tokens.employee, created.body.id);
  assert.equal(done.status, 'completed', done.error);
  assert.equal(fake.tickets.length, 1);
  const fields = verifyTicket(fake.tickets[0], { keys: keys(), nonces: new NonceCache() });
  assert.equal(fields.run, created.body.id);
  assert.equal(fields.route, 'priced');
  assert.equal(fields.model, 'synthetic-priced');
  assert.equal(fields.maxTokens, 512);
  assert.equal(fields.host, new URL(fake.endpoint).host);
  assert.equal(fields.path, '/v1/chat/completions');
  assert.equal(fake.requests[0].max_tokens, 512);
  // Invariant 11: the reservation the ticket names was persisted before the ticket existed.
  const row = (
    await service.c.store.pool.query('SELECT id, run_id, status, created_at FROM reservations WHERE id=$1', [
      fields.reservation,
    ])
  ).rows[0];
  assert.equal(row.run_id, created.body.id);
  assert.equal(row.status, 'settled');
  assert.ok(Math.floor(row.created_at.getTime() / 1000) <= fields.iat);
  // The ticket never carries a credential and the server key id is public.
  assert.doesNotMatch(Buffer.from(fake.tickets[0]!.split('.')[1], 'base64url').toString(), /sk-|secret|password/i);
});

// @req INV-11 INV-12
test('a free route gets a ticket without a reservation; a replayed ticket is detected', async () => {
  const captured: string[] = [];
  const runs = service.runs;
  const original = runs.engine;
  runs.engine = {
    run: (input: any, callbacks: any) =>
      original.run(input, {
        ...callbacks,
        onAttempt: async (attempt: any) => {
          const admission = await callbacks.onAttempt(attempt);
          captured.push(admission.ticket);
          return admission;
        },
      }),
  };
  try {
    const created = await call('POST', '/runs', 'employee', {
      mode: 'chat',
      preset: 'general',
      model: 'test',
      input: 'Synthetic free',
    });
    assert.equal((await untilTerminal(service, tokens.employee, created.body.id)).status, 'completed');
  } finally {
    runs.engine = original;
  }
  assert.equal(captured.length, 1);
  const nonces = new NonceCache();
  const fields = verifyTicket(captured[0], { keys: keys(), nonces });
  assert.equal(fields.reservation, null);
  assert.equal(fields.route, 'test');
  assert.throws(() => verifyTicket(captured[0], { keys: keys(), nonces }), { reason: 'replayed' });
});
