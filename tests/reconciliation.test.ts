import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TestService } from './harness.ts';
import { demoScope } from '../apps/server/src/store.ts';

const actor = { id: 'employee', workspace: 'demo', tenant: 'demo-org' };
const price = { inputPricePerMillion: 0.3, outputPricePerMillion: 1.2 };
const attempt = (id: string, runId: string, input: number) => ({
  id,
  runId,
  inputTokensBound: input,
  outputTokensBound: 0,
});

// @req M1-5 INV-11 M5-5
test('budget reservations interrupted by restart are reconciled by a fresh-password administrator', async () => {
  const service = await TestService.start();
  const { c } = service;
  try {
    const admin = await service.login('admin'),
      employee = await service.login('employee');
    await service.enableTestModel(admin);
    const run = (
      await service.request('POST', '/runs', employee, {
        mode: 'chat',
        model: 'test',
        preset: 'general',
        input: 'Synthetic budget run',
      })
    ).body;

    await c.budget.reserve(attempt('held-1', run.id, 4_000_000), actor, price);
    await assert.rejects(c.budget.reserve(attempt('held-2', run.id, 100), actor, price), /active or interrupted/);

    await service.simulateCrash();
    const events = await c.store.events('demo', run.id);
    assert.ok(
      events.some(
        e => e.type === 'budget.uncertain' && e.data.attemptId === 'held-1' && /no automatic retry/.test(e.data.reason),
      ),
    );
    const status = (await service.request('GET', '/budget', admin)).body;
    assert.equal(status.heldUsd, 0);
    assert.equal(status.uncertainCount, 1);
    assert.ok(status.uncertainUsd > 2);
    assert.equal(status.reservedUsd, status.uncertainUsd);

    // Not deadlocked, but the unreconciled amount still counts against the ceiling.
    await assert.rejects(c.budget.reserve(attempt('too-big', run.id, 4_000_000), actor, price), /budget exhausted/);

    const reconcile = (token: string | undefined, body: unknown) =>
      service.request('POST', '/budget/reservations/held-1/reconcile', token, body);
    const form = {
      actualUsd: 0.12,
      basis: 'Provider dashboard, synthetic',
      reason: 'Checked provider usage page',
      password: service.password,
    };
    assert.equal((await reconcile(employee, form)).status, 403);
    assert.equal((await service.request('GET', '/budget/reservations', employee)).status, 403);
    assert.equal((await reconcile(admin, { ...form, password: 'wrong-password' })).status, 401);
    assert.equal((await reconcile(admin, { ...form, reason: '' })).status, 400);
    assert.equal((await reconcile(admin, { ...form, actualUsd: -1 })).status, 400);
    assert.equal((await reconcile(admin, { ...form, basis: undefined })).status, 400);
    const apiKey = (
      await service.request('POST', '/api-keys', admin, {
        name: 'Budget client',
        scopes: ['runs:read'],
        reason: 'Synthetic key check',
        password: service.password,
      })
    ).body;
    assert.equal((await reconcile(apiKey.token, form)).status, 403);

    const done = await reconcile(admin, form);
    assert.equal(done.status, 200);
    assert.equal(done.body.status, 'reconciled');
    assert.equal((await reconcile(admin, form)).status, 409);

    const after = (await service.request('GET', '/budget', admin)).body;
    assert.equal(after.uncertainCount, 0);
    assert.equal(after.reconciledUsd, 0.12);
    assert.equal(after.spentUsd, 0.12);
    const listed = (await service.request('GET', '/budget/reservations', admin)).body;
    assert.deepEqual(
      listed.map((r: any) => [r.id, r.status, r.actualUsd]),
      [['held-1', 'reconciled', 0.12]],
    );
    assert.ok(!JSON.stringify(listed).includes('Bound'));
    const trail = await c.store.events('demo', run.id);
    assert.ok(
      trail.some(
        e =>
          e.type === 'budget.reconciled' &&
          e.data.basis === 'Provider dashboard, synthetic' &&
          e.data.actualUsd === 0.12,
      ),
    );
    await c.budget.reserve(attempt('after', run.id, 100), actor, price);
  } finally {
    await service.close();
  }
});

// @req M4-2 INV-06 M4-1
test('uncertain commands are reconciled from receipts, retried once after definitive failure, and expire on devices', async () => {
  const service = await TestService.start();
  const { c } = service;
  const request = (method: string, path: string, token?: string, body?: unknown) =>
    service.request(method, path, token, body);
  try {
    const employee = await service.login('employee'),
      reviewer = await service.login('reviewer'),
      admin = await service.login('admin');
    await service.enableTestModel(admin);
    const run = (
      await request('POST', '/runs', employee, {
        mode: 'documents',
        model: 'test',
        preset: 'completeness',
        input: 'Synthetic fixture run',
      })
    ).body;

    const approved = async (content: string) => {
      const record = (await request('POST', `/runs/${run.id}/apps/lookup`, employee, { recordId: 'SYN-001' })).body;
      const proposal = (
        await request('POST', `/runs/${run.id}/proposals`, employee, {
          kind: 'fixture',
          content,
          destination: 'SYN-001',
          destinationDigest: record.digest,
        })
      ).body;
      const decision = {
        decision: 'approve',
        digest: proposal.digest,
        destination: proposal.destination,
        reason: 'Reviewed synthetic change',
        password: service.password,
        approvalMeaning: 'Reviewed exact change',
      };
      assert.equal((await request('POST', `/proposals/${proposal.id}/decision`, reviewer, decision)).status, 200);
      return proposal;
    };
    const markUncertain = async (proposalId: string, commandId: string) => {
      const command = (await c.store.get('command', commandId, demoScope))!;
      const proposal = (await c.store.get('proposal', proposalId, demoScope))!;
      await c.store.put('command', { ...command, status: 'uncertain' }, demoScope);
      await c.store.put('proposal', { ...proposal, status: 'uncertain' }, demoScope);
    };
    const eventTypes = async () => (await c.store.events('demo', run.id)).map(e => e.type);

    // Written at the service, but the outcome was lost: the receipt resolves it.
    const first = await approved('Synthetic change one');
    const executed = (await request('POST', `/proposals/${first.id}/execute`, employee, {})).body;
    assert.equal(executed.status, 'succeeded');
    assert.equal(executed.attempts, 1);
    await markUncertain(first.id, executed.id);
    assert.equal((await request('POST', `/proposals/${first.id}/execute`, employee, {})).status, 409);
    const outsider = (
      await request('POST', '/api-keys', admin, {
        name: 'Unassigned client',
        scopes: ['runs:read', 'commands:execute'],
        reason: 'Synthetic key check',
        password: service.password,
      })
    ).body;
    assert.equal((await request('POST', `/commands/${executed.id}/reconcile`, outsider.token, {})).status, 403);
    assert.equal((await request('POST', `/commands/${executed.id}/reconcile`, undefined, {})).status, 401);
    const found = await request('POST', `/commands/${executed.id}/reconcile`, employee, { reason: 'Check receipt' });
    assert.equal(found.status, 200);
    assert.equal(found.body.status, 'succeeded', JSON.stringify(found.body));
    assert.equal(found.body.receipt.basis, 'fixture-receipt');
    assert.equal((await c.store.get('proposal', first.id, demoScope))?.status, 'succeeded');
    assert.equal((await request('POST', `/commands/${executed.id}/reconcile`, employee, {})).status, 409);

    // Nothing was submitted: reconciliation finds no receipt, and the same command ID is retried.
    const second = await approved('Synthetic change two');
    const ghost = {
      id: 'ghost-command',
      runId: run.id,
      proposalId: second.id,
      workspace: 'demo',
      digest: second.digest,
      destination: 'SYN-001',
      status: 'uncertain',
      attempts: 1,
      expiresAt: 0,
    };
    await c.store.put('command', ghost, demoScope);
    await c.store.put(
      'proposal',
      { ...(await c.store.get('proposal', second.id, demoScope))!, status: 'uncertain', commandId: ghost.id },
      demoScope,
    );
    assert.equal((await request('POST', `/proposals/${second.id}/execute`, employee, {})).status, 409);
    const failed = await request('POST', `/commands/${ghost.id}/reconcile`, reviewer, {});
    assert.equal(failed.status, 200, JSON.stringify(failed.body));
    assert.equal(failed.body.status, 'failed');
    assert.equal(failed.body.receipt.basis, 'fixture-receipt-absent');
    assert.equal((await c.store.get('proposal', second.id, demoScope))?.status, 'failed');
    const retried = await request('POST', `/proposals/${second.id}/execute`, employee, {});
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    assert.equal(retried.body.id, ghost.id);
    assert.equal(retried.body.attempts, 2);
    assert.equal(retried.body.status, 'succeeded');
    assert.equal((await request('POST', `/proposals/${second.id}/execute`, employee, {})).status, 409);
    const types = await eventTypes();
    assert.equal(types.filter(t => t === 'command.attempt').length, 2);
    assert.equal(types.filter(t => t === 'command.reconciled').length, 2);

    // A retry re-checks authority: a revoked destination stops it.
    const third = await approved('Synthetic change three');
    const gone = { ...ghost, id: 'revoked-command', proposalId: third.id, digest: third.digest, status: 'failed' };
    await c.store.put('command', gone, demoScope);
    await c.store.put(
      'proposal',
      { ...(await c.store.get('proposal', third.id, demoScope))!, status: 'failed', commandId: gone.id },
      demoScope,
    );
    const policy = (await request('GET', '/policy', admin)).body;
    const narrowed = {
      ...policy,
      destinations: policy.destinations.filter((d: string) => d !== 'fixture'),
      reason: 'Revoke fixture destination for retry check',
      password: service.password,
    };
    assert.equal((await request('PUT', '/policy', admin, narrowed)).status, 200);
    assert.equal((await request('POST', `/proposals/${third.id}/execute`, employee, {})).status, 403);

    // Native commands: a stuck command expires lazily, and only the paired device reconciles it.
    const device = (await request('POST', '/devices', employee, { name: 'Synthetic Mac' })).body;
    const other = (await request('POST', '/devices', employee, { name: 'Other Mac' })).body;
    const doc = {
      id: 'device-command',
      runId: run.id,
      proposalId: first.id,
      workspace: 'demo',
      deviceId: device.id,
      digest: 'a'.repeat(64),
      destination: 'notes/a.md',
      status: 'executing',
      attempts: 1,
      expiresAt: Date.now() - 1000,
    };
    await c.store.put('command', doc, demoScope);
    await c.store.put(
      'proposal',
      { ...(await c.store.get('proposal', first.id, demoScope))!, status: 'executing', commandId: doc.id },
      demoScope,
    );
    const read = await request('GET', `/commands/${doc.id}`, employee);
    assert.equal(read.body.status, 'uncertain');
    assert.equal((await c.store.get('proposal', first.id, demoScope))?.status, 'uncertain');
    assert.ok((await eventTypes()).includes('command.uncertain'));
    assert.equal(
      (
        await request('POST', `/commands/${doc.id}/receipt`, device.token, {
          status: 'succeeded',
          digest: doc.digest,
          destination: doc.destination,
        })
      ).status,
      409,
    );
    assert.equal((await request('POST', `/commands/${doc.id}/reconcile`, employee, {})).status, 403);
    assert.equal(
      (await request('POST', `/commands/${doc.id}/reconcile`, other.token, { status: 'failed' })).status,
      403,
    );
    assert.equal(
      (
        await request('POST', `/commands/${doc.id}/reconcile`, device.token, {
          status: 'succeeded',
          digest: 'b'.repeat(64),
          destination: doc.destination,
        })
      ).status,
      409,
    );
    const observed = await request('POST', `/commands/${doc.id}/reconcile`, device.token, {
      status: 'succeeded',
      digest: doc.digest,
      destination: doc.destination,
    });
    assert.equal(observed.body.status, 'succeeded');
    assert.equal(observed.body.receipt.basis, 'device-observation');
  } finally {
    await service.close();
  }
});
