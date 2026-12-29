// Model dispatch: the one admission order for model calls from runs and qualification cases
// (caller checks → invariant-11 bound → budget meter → admission ticket) and the dispatch target.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { NonceCache, baseRoute, verifyTicket } from '@pin/runtime-pi/testing';
import { TestService } from './harness.ts';
import { modelDispatch } from '../apps/server/src/model-dispatch.ts';
import { EgressGateway } from '../apps/server/src/egress-gateway.ts';
import type { Actor } from '../apps/server/src/store.ts';
import type { ResolvedModelRoute } from '@pin/core';

let service: TestService;
let actor: Actor;

before(async () => {
  service = await TestService.start();
  const token = await service.login('employee');
  actor = await service.c.auth.actor({ headers: { authorization: 'Bearer ' + token } } as any);
});
after(() => service.close());

const attempt = (runId: string, outputTokensBound: number) => ({
  id: `att-${runId}`,
  runId,
  model: 'test',
  inputTokensBound: 4000,
  outputTokensBound,
  turn: 1,
});

const recorded = async (runId: string) =>
  (await service.c.store.events(actor.workspace, runId)).filter(e => e.type === 'model.attempt').length;

// @req INV-11 INV-12
test('an attempt is admitted only in order: caller checks, the frozen output bound, the meter, then the ticket', async () => {
  const checks: string[] = [];
  const dispatch = await modelDispatch(service.c, actor, baseRoute, {
    runId: 'dispatch-order',
    outputCap: 512,
    authorize: async () => void checks.push('authorize'),
  });
  // The synthetic route has no credential and never leaves through the gateway.
  assert.deepEqual(dispatch.target, {
    apiKey: undefined,
    dispatchBaseUrl: undefined,
    fetch: undefined,
    maxOutputTokens: 512,
  });

  // Invariant 11: an attempt priced for less than the frozen cap is refused before anything is recorded.
  await assert.rejects(dispatch.callbacks.onAttempt(attempt('dispatch-order', 511)), { statusCode: 500 });
  assert.deepEqual(checks, ['authorize']);
  assert.equal(await recorded('dispatch-order'), 0);

  const { ticket } = await dispatch.callbacks.onAttempt(attempt('dispatch-order', 512));
  assert.equal(await recorded('dispatch-order'), 1);
  const keys = new Map([[service.c.tickets.keyId, service.c.tickets.signer.publicKey]]);
  const fields = verifyTicket(ticket, { keys, nonces: new NonceCache() });
  assert.equal(fields.maxTokens, 512);
  assert.equal(fields.reservation, null, 'a free route records the attempt without a reservation');
  await dispatch.callbacks.onSettlement({ id: 'att-dispatch-order', outcome: 'completed' });
});

// @req INV-11
test('a refused caller check stops the attempt before the meter and the ticket', async () => {
  const dispatch = await modelDispatch(service.c, actor, baseRoute, {
    runId: 'dispatch-refused',
    outputCap: 512,
    authorize: async () => {
      throw Object.assign(new Error('Lease lost'), { statusCode: 503 });
    },
  });
  await assert.rejects(dispatch.callbacks.onAttempt(attempt('dispatch-refused', 512)), { statusCode: 503 });
  assert.equal(await recorded('dispatch-refused'), 0);
});

// @req INV-08 INV-12
test('behind the egress gateway the provider key is never read and requests go to the gateway', async () => {
  const route: ResolvedModelRoute = {
    ...baseRoute,
    location: 'company-private',
    endpoint: 'https://models.example/v1',
    credentialRef: 'unconfigured-secret',
  };
  // Without the gateway the unbound credential is refused: the key would be read for this route.
  await assert.rejects(
    modelDispatch(service.c, actor, route, { runId: 'direct', outputCap: 512, authorize: async () => {} }),
    { statusCode: 503 },
  );
  service.c.egress = new EgressGateway(new URL('http://gateway:8480'));
  try {
    const dispatch = await modelDispatch(service.c, actor, route, {
      runId: 'gateway',
      outputCap: 512,
      authorize: async () => {},
    });
    assert.equal(dispatch.target.apiKey, undefined);
    assert.equal(dispatch.target.dispatchBaseUrl, 'http://gateway:8480/models.example/v1');
  } finally {
    service.c.egress = undefined;
  }
});
