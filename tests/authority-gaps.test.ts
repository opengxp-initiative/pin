import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { TestService } from './harness.ts';
import { demoScope, digest } from '../apps/server/src/store.ts';

let service: TestService;
let tokens: Record<string, string>;

before(async () => {
  service = await TestService.start();
  tokens = {
    admin: await service.login('admin'),
    employee: await service.login('employee'),
    reviewer: await service.login('reviewer'),
  };
  await service.enableTestModel(tokens.admin);
});
after(() => service.close());

const call = (method: string, path: string, who: string, body?: unknown) =>
  service.request(method, path, tokens[who], body);

// @req M2-4 INV-04
test('a reviewer cannot approve the gate of a run they own', async () => {
  const created = await call('POST', '/runs', 'reviewer', {
    mode: 'documents',
    model: 'test',
    preset: 'completeness',
    input: 'Own run',
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const run = created.body;
  const device = (await call('POST', '/devices', 'reviewer', { name: 'Synthetic Mac' })).body;
  const grant = (
    await service.request('POST', `/devices/${device.id}/grants`, device.token, {
      label: 'folder',
      folderFingerprint: 'b'.repeat(64),
    })
  ).body;
  const added = await service.request('POST', `/runs/${run.id}/sources`, device.token, {
    name: 'a.txt',
    relativePath: 'a.txt',
    text: 'Purpose: synthetic',
    deviceId: device.id,
    grantId: grant.id,
  });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  const source = added.body;
  const proposal = (
    await call('POST', `/runs/${run.id}/proposals`, 'reviewer', {
      kind: 'document',
      content: '# Own draft',
      destination: 'own.md',
      sourceIds: [source.id],
      deviceId: device.id,
      grantId: grant.id,
    })
  ).body;
  assert.ok(proposal.id, JSON.stringify(proposal));
  const decided = await call('POST', `/proposals/${proposal.id}/decision`, 'reviewer', {
    decision: 'approve',
    digest: proposal.digest,
    destination: proposal.destination,
    reason: 'Approving my own draft',
    approvalMeaning: 'Reviewed exact content',
    password: service.password,
  });
  assert.equal(decided.status, 403);
  assert.match(decided.body.error, /self-approval/);
  assert.equal((await service.c.store.get('proposal', proposal.id, demoScope))?.status, 'pending');
});

// @req FR-03 INV-01
test('an expired session is refused', async () => {
  const token = await service.login('employee');
  assert.equal((await service.request('GET', '/me', token)).status, 200);
  const credential = (await service.c.store.get('credential', digest(token), demoScope))!;
  await service.c.store.put('credential', { ...credential, expiresAt: Date.now() - 1000 }, demoScope);
  const refused = await service.request('GET', '/me', token);
  assert.equal(refused.status, 401);
  assert.match(refused.body.error, /Expired or revoked/);
});

// @req INV-03
test('continuing a conversation after its configuration changed starts a new run with empty history', async () => {
  const chat = async (conversationId?: string) => {
    const created = await call('POST', '/runs', 'employee', {
      mode: 'chat',
      model: 'test',
      preset: 'general',
      input: 'Hello',
      conversationId,
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const run = created.body;
    for (let i = 0; i < 100; i++) {
      if ((await call('GET', `/runs/${run.id}`, 'employee')).body.run.status === 'completed') break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return run;
  };
  const configEvents = async (runId: string) =>
    (await service.c.store.events('demo', runId)).filter(e => e.type === 'context.config-changed');
  const first = await chat();
  const same = await chat(first.conversationId);
  assert.equal((await configEvents(same.id)).length, 0, 'unchanged configuration keeps history silently');
  const policy = (await call('GET', '/policy', 'admin')).body;
  const changed = await call('PUT', '/policy', 'admin', {
    ...policy,
    tools: policy.tools.filter((tool: string) => tool !== 'apps.browser'),
    reason: 'Narrow tools between continuations',
    password: service.password,
  });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  const next = await chat(first.conversationId);
  assert.notEqual(next.id, same.id, 'the continuation is an explicit new run');
  assert.notEqual(next.configHash, same.configHash);
  const [event] = await configEvents(next.id);
  assert.equal(event.data.historyAdmitted, false);
  assert.equal(event.data.previousRunId, same.id);
});
