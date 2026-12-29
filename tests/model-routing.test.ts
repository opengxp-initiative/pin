import { fakeCompletions } from '@pin/runtime-pi/testing';
import { untilTerminal } from './workspace-support.ts';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { TestService } from './harness.ts';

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

const request = (method: string, path: string, who: string, body?: unknown) =>
  service.request(method, path, tokens[who], body);
const startRun = (extra: Record<string, unknown> = {}) =>
  request('POST', '/runs', 'employee', { mode: 'documents', preset: 'completeness', input: 'Synthetic run', ...extra });
const me = async () => (await request('GET', '/me', 'employee')).body;
const registerLocal = async () => {
  const proposed = await request('POST', '/models', 'admin', {
    route: 'local',
    label: 'DGX Spark',
    modelId: 'spark/default',
    endpoint: 'http://127.0.0.1:9/v1',
    location: 'company-private',
    trust: 'operator-attested',
    provenanceKind: 'mutable-alias',
    provenance: 'Synthetic endpoint standing in for the company-private runtime',
    dataLocation: 'Test host loopback',
    reason: 'Register synthetic local route',
    password: service.password,
  });
  assert.equal(proposed.status, 200, JSON.stringify(proposed.body));
  return request('POST', '/models/local/decision', 'reviewer', {
    decision: 'approve',
    expectedVersion: 1,
    reason: 'Checked endpoint and provenance',
    password: service.password,
  });
};
async function setPolicy(changes: (policy: any) => void) {
  const policy = (await request('GET', '/policy', 'admin')).body;
  changes(policy);
  return request('PUT', '/policy', 'admin', {
    ...policy,
    reason: 'Routing test policy change',
    password: service.password,
  });
}

// @req INV-02
test('without a local route the non-hosted route is preferred over hosted and the decision is recorded', async () => {
  const created = await startRun();
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.model, 'test');
  assert.equal(created.body.routing.source, 'fallback');
  assert.equal(created.body.routing.route, 'test');
  const explicit = (await startRun({ model: 'test' })).body;
  assert.equal(explicit.routing.source, 'request');
  // Same effective model: the selection path must not change the frozen configuration.
  assert.equal(explicit.configHash, created.body.configHash);
  assert.equal(explicit.input, 'Synthetic run');
});

// @req INV-02
test('company-private wins the fallback, an explicit model still wins over it, and /me exposes labels', async () => {
  assert.equal((await registerLocal()).status, 200);
  assert.equal((await setPolicy(p => p.models.push('local'))).status, 200);
  const fallback = (await startRun()).body;
  assert.deepEqual([fallback.model, fallback.routing.source], ['local', 'fallback']);
  const explicit = (await startRun({ model: 'deepseek' })).body;
  assert.deepEqual([explicit.model, explicit.routing.source], ['deepseek', 'request']);

  const body = await me();
  assert.deepEqual(body.defaultModels, { chat: 'local', documents: 'local', apps: 'local' });
  const labels = Object.fromEntries(body.modelRoutes.map((r: any) => [r.route, r.label]));
  assert.equal(labels.local, 'DGX Spark · spark/default');
  assert.match(labels.deepseek, /hosted, paid/);
  assert.match(labels.test, /synthetic test/);
});

// @req M1-3
test('policy validates defaultModels and a workspace default is used per mode', async () => {
  assert.equal((await setPolicy(p => (p.defaultModels = { documents: 'nonexistent' }))).status, 400);
  assert.equal((await setPolicy(p => (p.defaultModels = { documents: 'Bad Route' }))).status, 400);
  assert.equal(
    (
      await setPolicy(p => {
        p.models = p.models.filter((m: string) => m !== 'deepseek');
        p.defaultModels = { documents: 'deepseek' };
      })
    ).status,
    400,
  );
  assert.equal((await setPolicy(p => (p.defaultModels = { documents: 'deepseek' }))).status, 200);
  const documents = (await startRun()).body;
  assert.deepEqual([documents.model, documents.routing.source], ['deepseek', 'workspace-default']);
  const apps = (await startRun({ mode: 'apps', preset: 'application' })).body;
  assert.deepEqual([apps.model, apps.routing.source], ['local', 'fallback']);
  assert.deepEqual((await me()).defaultModels, { chat: 'local', documents: 'deepseek', apps: 'local' });
  assert.equal((await startRun({ model: 'local' })).body.routing.source, 'request');
});

// @req M1-3 INV-12
test('localOnly excludes hosted routes from defaults and rejects a hosted default', async () => {
  assert.equal(
    (await setPolicy(p => ((p.localOnly = true), (p.defaultModels = { documents: 'deepseek' })))).status,
    400,
  );
  assert.equal((await setPolicy(p => ((p.localOnly = true), (p.defaultModels = undefined)))).status, 200);
  const run = (await startRun()).body;
  assert.deepEqual([run.model, run.routing.source], ['local', 'fallback']);
  assert.deepEqual((await me()).defaultModels, { chat: 'local', documents: 'local', apps: 'local' });
  // The picker offers only what dispatch admits: no hosted route, and no test route under local-only.
  assert.deepEqual((await me()).models, ['local']);
  assert.equal((await setPolicy(p => (p.localOnly = false))).status, 200);
});

// @req M5-2 M1-3
test('a revoked default rejects creation, and a revoked route at dispatch still fails', async () => {
  assert.equal((await setPolicy(p => (p.defaultModels = { documents: 'local' }))).status, 200);
  const bound = (await startRun()).body;
  assert.deepEqual([bound.model, bound.routing.source], ['local', 'workspace-default']);
  const revoked = await request('POST', '/models/local/decision', 'reviewer', {
    decision: 'revoke',
    expectedVersion: 1,
    reason: 'Endpoint withdrawn',
    password: service.password,
  });
  assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
  const rejected = await startRun();
  assert.equal(rejected.status, 403);
  assert.equal((await me()).defaultModels.documents, null);
  const dispatched = await request('POST', `/runs/${bound.id}/infer`, 'employee', { input: 'Synthetic question' });
  assert.equal(dispatched.status, 403);
  // Chat has no configured default, so it falls back to the next eligible route rather than the revoked one.
  const chat = await startRun({ mode: 'chat', preset: 'general' });
  assert.deepEqual([chat.body.model, chat.body.routing.source], ['test', 'fallback']);
});

// @req M1-3 FR-37 INV-12
test('a configured item is frozen in the run and its actual identity and refusal are retained in evidence', async t => {
  const expected = 'sha256:' + '1'.repeat(64);
  const other = 'sha256:' + '2'.repeat(64);
  const fake = await fakeCompletions([
    { text: 'Accepted.', configuredItemId: expected },
    { text: 'Must not display.', configuredItemId: other },
  ]);
  t.after(() => fake.close());
  const model = {
    route: 'tap-node',
    modelId: 'local',
    endpoint: fake.endpoint,
    location: 'company-private',
    trust: 'operator-attested',
    provenanceKind: 'owned-artifact',
    provenance: 'Synthetic Tap HTTP test',
    dataLocation: 'Loopback',
    reason: 'Synthetic identity',
    password: service.password,
  };
  assert.equal((await request('POST', '/models', 'admin', { ...model, configuredItemId: 'wrong' })).status, 400);
  const added = await request('POST', '/models', 'admin', { ...model, configuredItemId: expected });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  const approved = await request('POST', '/models/tap-node/decision', 'reviewer', {
    decision: 'approve',
    expectedVersion: 1,
    reason: 'Synthetic checks passed',
    password: service.password,
  });
  assert.equal(approved.status, 200);
  assert.equal(
    (
      await setPolicy(p => {
        p.defaultModels = undefined;
        p.models.push('tap-node');
      })
    ).status,
    200,
  );
  for (const id of [expected, other]) {
    const created = await startRun({ model: 'tap-node' });
    assert.equal(created.status, 200);
    assert.equal(created.body.modelConfig.configuredItemId, expected);
    const path = '/runs/' + created.body.id;
    const call = await request('POST', path + '/infer', 'employee', { input: 'Synthetic' });
    assert.equal(call.status, 200, JSON.stringify(call.body));
    const run = await untilTerminal(service, tokens.employee, created.body.id);
    assert.equal(run.status, id === expected ? 'completed' : 'failed', JSON.stringify(run.error));
    if (id !== expected) assert(!run.output);
    const evidence = await request('GET', path + '/evidence', 'employee');
    assert.equal(evidence.status, 200);
    const event = evidence.body.manifest.events.find((e: any) => e.type === 'model.settled');
    assert.equal(event.data.configuredItemId, id);
    assert.equal(event.data.identityIssue, id === expected ? undefined : 'mismatch');
  }
});
