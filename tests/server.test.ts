import { test } from 'node:test';
const price = { inputPricePerMillion: 0.3, outputPricePerMillion: 1.2 };
import assert from 'node:assert/strict';
import { TestService, testEvent } from './harness.ts';
import { Store, digest, demoScope } from '../apps/server/src/store.ts';
import { jsonDigest } from '../apps/server/src/manifest-digest.ts';
import { PinClient } from '@pin/sdk';
import { Budget } from '../apps/server/src/budget.ts';
import { syntheticPdf } from './pdf-fixture.ts';
import { fixtureDocx } from '../apps/server/src/documents.ts';
import { ExtractWorkerProcess } from '../deploy/local-extract.ts';
// @req INV-01 INV-04 INV-07 INV-11 M0-1 M1-2 M2-1 M2-3 M2-4 M2-6 M4-3 M4-4 FR-16 FR-20
test('authenticated service enforces shared authority, retained revisions, budgets and append-only Trail', async () => {
  const worker = await ExtractWorkerProcess.start();
  const service = await TestService.start();
  const { app, c, commands } = service;
  const values = { PIN_BOOTSTRAP_PASSWORD: service.password };
  const request = (method: string, path: string, token?: string, body?: unknown) =>
    service.request(method, path, token, body);
  const address = app.server.address();
  const baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  try {
    assert.equal((await request('GET', '/me')).status, 401);
    const login = async (username: string) =>
      (await request('POST', '/auth/login', undefined, { username, password: values.PIN_BOOTSTRAP_PASSWORD })).body
        .token;
    const employee = await login('employee'),
      admin = await login('admin'),
      reviewer = await login('reviewer');
    let policy = (await request('GET', '/policy', admin)).body;
    policy.models.push('test');
    policy.reason = 'Enable explicit test route for synthetic integration checks';
    policy.password = values.PIN_BOOTSTRAP_PASSWORD;
    policy = (await request('PUT', '/policy', admin, policy)).body;
    const chat = (
      await request('POST', '/runs', employee, {
        mode: 'chat',
        model: 'test',
        preset: 'general',
        input: 'Synthetic chat check',
      })
    ).body;
    for (let i = 0; i < 100; i++) {
      {
        const status = (await request('GET', '/runs/' + chat.id, employee)).body.run.status;
        if (status !== 'running' && status !== 'queued') break;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal((await request('GET', '/runs/' + chat.id, employee)).body.run.status, 'completed');
    assert.equal((await request('GET', '/runs/' + chat.id, admin)).status, 403);
    assert.equal((await request('GET', '/conversations', admin)).body.length, 0);
    const run = (
      await request('POST', '/runs', employee, {
        mode: 'documents',
        model: 'test',
        preset: 'completeness',
        input: 'Synthetic SOP checklist',
      })
    ).body;
    assert.equal(run.status, 'completed');
    const privateAppend = (
      await request('POST', '/runs', employee, {
        conversationId: run.conversationId,
        mode: 'chat',
        model: 'test',
        preset: 'general',
        input: 'Private casual continuation',
      })
    ).body;
    const reviewedConversation = await request('GET', '/conversations/' + run.conversationId, reviewer);
    assert.equal(reviewedConversation.status, 200);
    assert.ok(!reviewedConversation.body.runs.some((r: any) => r.id === privateAppend.id));
    assert.equal((await request('GET', '/runs/' + privateAppend.id, reviewer)).status, 403);
    const text =
      'Purpose: demonstration\nScope: synthetic\nResponsibilities: demo team\nProcedure: inspect\nReferences: training';
    const source = (
      await request('POST', `/runs/${run.id}/sources`, employee, {
        name: 'synthetic.txt',
        rawBase64: Buffer.from(text).toString('base64'),
      })
    ).body;
    assert.equal(source.digest, digest(text));
    const word = await fixtureDocx(text);
    const wordSource = await request('POST', `/runs/${run.id}/sources`, employee, {
      name: 'synthetic.docx',
      rawBase64: word.toString('base64'),
    });
    assert.equal(wordSource.status, 200);
    assert.match(wordSource.body.text, /Purpose/);
    const pdf = await request('POST', `/runs/${run.id}/sources`, employee, {
      name: 'synthetic.pdf',
      rawBase64: syntheticPdf().toString('base64'),
    });
    assert.equal(pdf.status, 200);
    assert.match(pdf.body.text, /Purpose/);
    const inferred = await Promise.all([
      request('POST', `/runs/${run.id}/infer`, employee, { input: 'Evaluate the synthetic source' }),
      request('POST', `/runs/${run.id}/infer`, employee, { input: 'Evaluate the synthetic source' }),
    ]);
    assert.deepEqual(inferred.map(r => r.status).sort(), [200, 409]);
    for (let i = 0; i < 100; i++) {
      if (['completed', 'failed'].includes((await request('GET', '/runs/' + run.id, employee)).body.run.status)) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal((await request('GET', '/runs/' + run.id, employee)).body.run.status, 'completed');
    assert.equal(
      (await request('POST', `/runs/${run.id}/infer`, employee, { input: 'Overwrite prior result' })).status,
      409,
    );
    const analyzed = await request('POST', `/runs/${run.id}/analyze`, employee, {});
    assert.equal(analyzed.status, 200);
    assert.match(analyzed.body.report, /pin-source:/);
    const proposal = analyzed.body.proposal;
    assert.equal(
      (
        await request('POST', `/proposals/${proposal.id}/decision`, employee, {
          decision: 'approve',
          digest: proposal.digest,
          destination: proposal.destination,
          reason: 'Reviewed exact source',
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await request('POST', `/proposals/${proposal.id}/decision`, reviewer, {
          decision: 'approve',
          digest: 'stale',
          destination: proposal.destination,
          reason: 'Reviewed',
          password: values.PIN_BOOTSTRAP_PASSWORD,
          approvalMeaning: 'Reviewed exact content',
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await request('POST', `/proposals/${proposal.id}/decision`, reviewer, {
          decision: 'approve',
          digest: proposal.digest,
          destination: proposal.destination,
          reason: 'Reviewed synthetic evidence',
          password: values.PIN_BOOTSTRAP_PASSWORD,
          approvalMeaning: 'Reviewed exact content and source',
        })
      ).status,
      200,
    );
    assert.equal((await request('POST', `/proposals/${proposal.id}/execute`, employee, {})).status, 403);
    assert.equal(
      (
        await request('POST', `/runs/${run.id}/proposals`, employee, {
          kind: 'document',
          content: 'x',
          destination: '../escape.md',
        })
      ).status,
      400,
    );
    const lookup =
      (await request('POST', `/runs/${run.id}/apps/lookup`, employee, { recordId: 'SYN-001' })).body.record ??
      (await request('GET', '/fixture/records', employee)).body[0];
    const fixture = (
      await request('POST', `/runs/${run.id}/proposals`, employee, {
        kind: 'fixture',
        content: 'Synthetic reviewed change',
        destination: 'SYN-001',
        destinationDigest: lookup.digest,
      })
    ).body;
    assert.equal(
      (
        await request('POST', `/proposals/${fixture.id}/decision`, reviewer, {
          decision: 'approve',
          digest: fixture.digest,
          destination: fixture.destination,
          reason: 'Reviewed synthetic change',
          password: values.PIN_BOOTSTRAP_PASSWORD,
          approvalMeaning: 'Reviewed exact change',
        })
      ).status,
      200,
    );
    const written = await request('POST', `/proposals/${fixture.id}/execute`, employee, {});
    assert.equal(written.body.status, 'succeeded');
    assert.equal((await request('POST', `/proposals/${fixture.id}/execute`, employee, {})).status, 409);
    const bundle = (await request('GET', `/runs/${run.id}/evidence`, reviewer)).body;
    assert.equal((await request('POST', '/evidence/verify', reviewer, { bundle })).body.valid, true);
    bundle.contents[0].rawBase64 = Buffer.from('tampered').toString('base64');
    assert.equal((await request('POST', '/evidence/verify', reviewer, { bundle })).body.valid, false);
    const pristine = (await request('GET', `/runs/${run.id}/evidence`, reviewer)).body;
    const payloadAttack = structuredClone(pristine);
    payloadAttack.manifest.events[0].data = { tampered: true };
    payloadAttack.manifestDigest = jsonDigest(payloadAttack.manifest);
    assert.equal((await request('POST', '/evidence/verify', reviewer, { bundle: payloadAttack })).body.valid, false);
    const omission = structuredClone(pristine);
    omission.manifest.contents = [];
    omission.contents = [];
    omission.manifestDigest = jsonDigest(omission.manifest);
    assert.equal((await request('POST', '/evidence/verify', reviewer, { bundle: omission })).body.valid, false);
    const fakeCommand = {
      id: 'concurrent-receipt',
      proposalId: proposal.id,
      runId: run.id,
      workspace: 'demo',
      status: 'executing',
    };
    await c.store.put('command', fakeCommand, demoScope);
    const receipts = await Promise.allSettled([
      commands.receipt({ id: 'employee', workspace: 'demo', tenant: 'demo-org' }, fakeCommand, {
        status: 'failed',
      }),
      commands.receipt({ id: 'employee', workspace: 'demo', tenant: 'demo-org' }, fakeCommand, {
        status: 'succeeded',
      }),
    ]);
    assert.equal(receipts.filter(r => r.status === 'fulfilled').length, 1);
    await c.store.put('command', { ...fakeCommand, id: 'restart-command' }, demoScope);
    await service.recover();
    assert.equal((await c.store.get('command', 'restart-command', demoScope))?.status, 'uncertain');
    assert.equal((await c.store.get('proposal', proposal.id, demoScope))?.status, 'uncertain');
    const key = (
      await request('POST', '/api-keys', admin, {
        name: 'Independent client',
        scopes: ['runs:read'],
        reason: 'Synthetic key check',
        password: values.PIN_BOOTSTRAP_PASSWORD,
      })
    ).body;
    assert.equal(
      (await request('POST', '/runs', key.token, { mode: 'chat', model: 'test', preset: 'general', input: 'Bypass' }))
        .status,
      403,
    );
    assert.equal((await request('GET', '/runs/' + run.id, key.token)).status, 403);
    policy = (await request('GET', '/policy', admin)).body;
    policy.localOnly = true;
    policy.reason = 'Verify private inference policy';
    policy.password = values.PIN_BOOTSTRAP_PASSWORD;
    assert.equal((await request('PUT', '/policy', admin, policy)).status, 200);
    assert.equal(
      (
        await request('POST', '/runs', employee, {
          mode: 'chat',
          model: 'deepseek',
          preset: 'general',
          input: 'Hosted forbidden',
        })
      ).status,
      403,
    );
    policy = (await request('GET', '/policy', admin)).body;
    policy.localOnly = false;
    policy.reason = 'Restore synthetic test route after denial check';
    policy.password = values.PIN_BOOTSTRAP_PASSWORD;
    assert.equal((await request('PUT', '/policy', admin, policy)).status, 200);
    const idemBody = {
      mode: 'documents',
      model: 'test',
      preset: 'completeness',
      input: 'Idempotent synthetic source case',
    };
    const createIdem = async (payload: any) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/runs',
        headers: { authorization: 'Bearer ' + employee, 'idempotency-key': 'test-create-unique' },
        payload,
      });
    const once = await createIdem(idemBody),
      twice = await createIdem(idemBody);
    assert.equal(once.statusCode, 200);
    assert.ok(once.json().id);
    assert.equal(twice.statusCode, 200);
    assert.equal(once.json().id, twice.json().id);
    assert.equal((await createIdem({ ...idemBody, input: 'changed' })).statusCode, 409);
    const client = (
      await request('POST', '/api-keys', admin, {
        name: 'Delegated synthetic client',
        scopes: ['runs:read', 'runs:write'],
        reason: 'Synthetic key check',
        password: values.PIN_BOOTSTRAP_PASSWORD,
      })
    ).body;
    const external = new PinClient(baseUrl, client.token);
    const externalRun = await external.createRun({
      mode: 'documents',
      model: 'test',
      preset: 'completeness',
      input: 'Synthetic independent SDK request',
    });
    assert.ok(externalRun.id);
    assert.equal((await external.getRun(externalRun.id)).run.actorId, client.actor.id);
    await assert.rejects(external.getRun(run.id), /access denied/);
    const delegation = (
      await request('POST', '/delegations', employee, {
        clientId: client.actor.id,
        scopes: ['runs:read'],
        purpose: 'Synthetic scoped acceptance',
      })
    ).body;
    assert.equal((await request('GET', '/runs/' + run.id, delegation.token)).status, 200);
    assert.equal((await request('POST', '/runs', delegation.token, idemBody)).status, 403);
    await request('DELETE', '/delegations/' + delegation.id, employee);
    assert.equal((await request('GET', '/runs/' + run.id, delegation.token)).status, 403);
    assert.equal(
      (
        await request('POST', '/webhooks', admin, {
          destination: 'https://example.com',
          events: ['command.succeeded'],
          reason: 'Synthetic webhook',
          password: values.PIN_BOOTSTRAP_PASSWORD,
        })
      ).status,
      400,
    );
    const webhook = (
      await request('POST', '/webhooks', admin, {
        destination: 'fixture',
        events: ['command.succeeded'],
        reason: 'Synthetic webhook',
        password: values.PIN_BOOTSTRAP_PASSWORD,
      })
    ).body;
    assert.ok(webhook.secret);
    await c.store.event(
      { id: 'employee', workspace: 'demo', tenant: 'demo-org' },
      'command.succeeded',
      { synthetic: true },
      run.id,
    );
    for (let i = 0; i < 100; i++) {
      if (
        (await c.store.list('delivery', demoScope)).some(
          d => d.subscriptionId === webhook.id && d.status === 'delivered',
        )
      )
        break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const deliveries = (await c.store.list('delivery', demoScope)).filter(d => d.subscriptionId === webhook.id);
    assert.ok(deliveries.some(d => d.status === 'delivered' && d.receipt.verified));
    await Promise.all(
      Array.from({ length: 12 }, (_, n) =>
        c.store.event(
          { id: 'employee', workspace: 'demo', tenant: 'demo-org' },
          testEvent('test.concurrent-append'),
          { n },
          run.id,
        ),
      ),
    );
    const evidence = (await request('GET', `/runs/${run.id}/evidence`, reviewer)).body;
    evidence.manifest.events.pop();
    evidence.manifestDigest = jsonDigest(evidence.manifest);
    assert.equal((await request('POST', '/evidence/verify', reviewer, { bundle: evidence })).body.valid, false);
    const actor = { id: 'employee', workspace: 'demo', tenant: 'demo-org' };
    await c.budget.reserve({ id: 'a1', runId: run.id, inputTokensBound: 1000, outputTokensBound: 1024 }, actor, price);
    await assert.rejects(
      c.budget.reserve({ id: 'a2', runId: run.id, inputTokensBound: 1000, outputTokensBound: 1024 }, actor, price),
      /active/,
    );
    await c.budget.settle({ id: 'a1', outcome: 'completed', usage: { input: 100, output: 50 } }, actor, price);
    const b = new Budget(c.store);
    assert.ok((await b.status(actor)).spentUsd > 0);
    await b.reserve({ id: 'a2', runId: run.id, inputTokensBound: 1000, outputTokensBound: 1024 }, actor, price);
    await b.settle({ id: 'a2', outcome: 'uncertain' }, actor, price);
    assert.ok((await b.status(actor)).reservedUsd > 0);
    await assert.rejects(
      b.reserve({ id: 'a3', runId: run.id, inputTokensBound: 20000000, outputTokensBound: 1024 }, actor, price),
      /budget exhausted/,
    );
    await assert.rejects(c.store.pool.query('UPDATE events SET type=$1', ['tamper']), /permission denied/);
    await assert.rejects(c.store.pool.query('DELETE FROM events'), /permission denied/);
    const events = await c.store.events('demo');
    let previous = '0'.repeat(64);
    for (const e of events) {
      assert.equal(e.prevHash, previous);
      assert.equal(e.hash, digest(previous + '\n' + e.payload));
      previous = e.hash;
    }
  } finally {
    await service.close();
    await worker.close();
  }
});
