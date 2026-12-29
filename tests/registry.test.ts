import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { TestService } from './harness.ts';
import { demoScope } from '../apps/server/src/store.ts';
import { seedRegistry } from '../apps/server/src/registry-seed.ts';

let service: TestService;
let tokens: Record<string, string>;
let fake: Server;
let fakeUrl: string;

// Minimal OpenAI-compatible streaming endpoint so company-private routes run for real.
function startFakeModel() {
  return new Promise<void>(resolve => {
    fake = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const chunk = (delta: object, finish: string | null, usage?: object) =>
          `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'fake', choices: usage ? [] : [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`;
        res.write(chunk({ role: 'assistant', content: 'Synthetic local reply' }, null));
        res.write(chunk({}, 'stop'));
        res.write(chunk({}, null, { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 }));
        res.end('data: [DONE]\n\n');
      });
    }).listen(0, '127.0.0.1', () => {
      fakeUrl = `http://127.0.0.1:${(fake.address() as { port: number }).port}/v1`;
      resolve();
    });
  });
}

before(async () => {
  await startFakeModel();
  service = await TestService.start();
  // Synthetic names never reach DNS: models.example.test is public, internal.example.test private.
  const answers: Record<string, string[]> = {
    'models.example.test': ['93.184.216.34'],
    'internal.example.test': ['10.20.30.40'],
  };
  service.c.network.resolve = async host => answers[host] ?? (host === '127.0.0.1' ? [host] : []);
  tokens = {
    admin: await service.login('admin'),
    employee: await service.login('employee'),
    reviewer: await service.login('reviewer'),
  };
  await service.enableTestModel(tokens.admin);
});
after(async () => {
  fake.close();
  await service.close();
});

const content = (extra: Record<string, unknown> = {}) => ({
  route: 'local',
  modelId: 'fake-local-1',
  endpoint: fakeUrl,
  location: 'company-private',
  trust: 'operator-attested',
  provenanceKind: 'mutable-alias',
  provenance: 'Synthetic fake endpoint standing in for owner-hosted inference',
  dataLocation: 'Test host loopback',
  ...extra,
});
const withAuth = (extra: Record<string, unknown> = {}) => ({
  reason: 'Register synthetic model route',
  password: service.password,
  ...extra,
});
const propose = (extra: Record<string, unknown> = {}, who = 'admin') =>
  service.request('POST', '/models', tokens[who], withAuth(content(extra)));
const revise = (route: string, changes: Record<string, unknown>) =>
  service.request('POST', `/models/${route}/revisions`, tokens.admin, withAuth(changes));
const decide = (route: string, version: number, decision = 'approve', who = 'reviewer', password = service.password) =>
  service.request('POST', `/models/${route}/decision`, tokens[who], {
    decision,
    expectedVersion: version,
    reason: 'Checked endpoint and provenance',
    password,
  });
const registry = async () =>
  (await service.request('GET', '/models/registry', tokens.employee)).body as Array<Record<string, any>>;
const startRun = (model: string, mode = 'documents') =>
  service.request('POST', '/runs', tokens.employee, {
    mode,
    model,
    preset: mode === 'chat' ? 'general' : 'completeness',
    input: 'Synthetic run',
  });
const infer = (runId: string) =>
  service.request('POST', `/runs/${runId}/infer`, tokens.employee, { input: 'Synthetic question' });
async function setPolicy(changes: (policy: any) => void) {
  const policy = (await service.request('GET', '/policy', tokens.admin)).body;
  changes(policy);
  return service.request('PUT', '/policy', tokens.admin, {
    ...policy,
    reason: 'Registry test policy change',
    password: service.password,
  });
}

// @req FR-17
test('bootstrap seeds approved test and deepseek routes and no local route without environment', async () => {
  const entries = await registry();
  const byRoute = Object.fromEntries(entries.map(entry => [entry.route, entry]));
  assert.equal(byRoute.test.status, 'approved');
  assert.equal(byRoute.deepseek.status, 'approved');
  assert.equal(byRoute.deepseek.location, 'hosted');
  assert.equal(byRoute.deepseek.providerProfile, 'deepseek');
  assert.equal(byRoute.deepseek.inputPricePerMillion, 0.3);
  assert.equal(byRoute.deepseek.credentialRef, 'deepseek');
  assert.equal(byRoute.local, undefined);
});

// @req FR-17 INV-12
test('registration validates endpoints, pricing and authority without contacting the endpoint', async () => {
  const bad = [
    { endpoint: 'http://user:secret@127.0.0.1:9/v1' },
    { endpoint: 'http://127.0.0.1:9/v1?key=1' },
    { endpoint: 'http://127.0.0.1:9/v1#frag' },
    { endpoint: 'ftp://127.0.0.1/v1' },
    { endpoint: 'not a url' },
    {
      route: 'hosted-http',
      location: 'hosted',
      trust: 'provider-contract',
      endpoint: 'http://models.example.test/v1',
      inputPricePerMillion: 1,
      outputPricePerMillion: 2,
    },
    {
      route: 'hosted-loop',
      location: 'hosted',
      trust: 'provider-contract',
      endpoint: 'https://127.0.0.1/v1',
      inputPricePerMillion: 1,
      outputPricePerMillion: 2,
    },
    {
      route: 'hosted-free',
      location: 'hosted',
      trust: 'provider-contract',
      endpoint: 'https://models.example.test/v1',
    },
    {
      route: 'hosted-internal',
      location: 'hosted',
      trust: 'provider-contract',
      endpoint: 'https://internal.example.test/v1',
      inputPricePerMillion: 1,
      outputPricePerMillion: 2,
    },
    {
      route: 'hosted-mapped',
      location: 'hosted',
      trust: 'provider-contract',
      endpoint: 'https://[::ffff:10.0.0.1]/v1',
      inputPricePerMillion: 1,
      outputPricePerMillion: 2,
    },
    { route: 'Bad Slug' },
    { route: 'x'.repeat(60) },
    { credentialRef: 'not a ref' },
    { extraneous: true },
  ];
  for (const change of bad) assert.equal((await propose(change)).status, 400, JSON.stringify(change));
  assert.equal((await propose({}, 'employee')).status, 403);
  assert.equal((await propose({}, 'reviewer')).status, 403);
  assert.equal(
    (await service.request('POST', '/models', tokens.admin, withAuth({ ...content(), password: 'wrong-password' })))
      .status,
    401,
  );
  assert.equal(
    (await registry()).find(entry => entry.route === 'local'),
    undefined,
  );
});

// @req FR-17 M2-4
test('a different human approves; the proposer and unauthorised callers cannot', async () => {
  const proposed = await propose();
  assert.equal(proposed.status, 200);
  assert.equal(proposed.body.status, 'proposed');
  assert.equal((await propose()).status, 409);
  assert.equal((await decide('local', 1, 'approve', 'admin')).status, 403);
  assert.equal((await decide('local', 1, 'approve', 'employee')).status, 403);
  assert.equal((await decide('local', 1, 'approve', 'reviewer', 'wrong-password')).status, 401);
  assert.equal((await decide('local', 2)).status, 404);
  // Not approved yet: no dispatch and no policy entry.
  assert.equal((await startRun('local')).status, 403);
  assert.equal((await setPolicy(policy => policy.models.push('local'))).status, 200);
  assert.equal((await startRun('local')).status, 403);
  const decided = await decide('local', 1);
  assert.equal(decided.status, 200);
  assert.equal(decided.body.status, 'approved');
  assert.equal(decided.body.decidedBy, 'reviewer');
  assert.equal((await decide('local', 1)).status, 409);
  const events = (await service.c.store.events('demo')).filter(event => event.type.startsWith('model.'));
  assert.ok(events.some(event => event.type === 'model.proposed' && event.actorId === 'admin'));
  assert.ok(events.some(event => event.type === 'model.approved' && event.actorId === 'reviewer'));
});

// @req FR-17 M1-3
test('rejected routes never dispatch and policy cannot enable an unapproved route', async () => {
  assert.equal((await propose({ route: 'rejected-one' })).status, 200);
  assert.equal((await decide('rejected-one', 1, 'reject')).body.status, 'rejected');
  assert.equal((await startRun('rejected-one')).status, 403);
  assert.equal((await startRun('never-registered')).status, 403);
  assert.equal((await setPolicy(policy => policy.models.push('rejected-one'))).status, 403);
  assert.equal((await setPolicy(policy => policy.models.push('Bad Slug'))).status, 400);
});

// @req FR-17 INV-02
test('approved company-private routes run through Pi and satisfy local-only policy; hosted ones do not', async () => {
  const run = (await startRun('local')).body;
  assert.equal(run.modelConfig.revisionId, 'model-rev:local:v1');
  assert.deepEqual(run.configManifest.modelRevision, { route: 'local', revisionId: 'model-rev:local:v1', version: 1 });
  const done = await infer(run.id);
  assert.equal(done.status, 200);
  assert.equal(
    (
      await setPolicy(policy => {
        policy.localOnly = true;
      })
    ).status,
    200,
  );
  try {
    assert.equal((await startRun('local')).status, 200);
    assert.equal((await startRun('deepseek')).status, 403);
    assert.equal((await startRun('test')).status, 403);
    assert.equal((await propose({ route: 'attested-none', trust: 'none' })).status, 200);
    assert.equal((await decide('attested-none', 1)).status, 200);
    assert.equal((await setPolicy(policy => policy.models.push('attested-none'))).status, 200);
    assert.equal((await startRun('attested-none')).status, 403);
  } finally {
    await setPolicy(policy => {
      policy.localOnly = false;
    });
  }
});

// @req INV-02 INV-03 FR-17
test('a model revision changes the config hash, blocks continuation and supersedes the old version', async () => {
  const before = (await startRun('local')).body;
  assert.equal(
    (await revise('local', { modelId: 'fake-local-2', reason: 'Switch to the second synthetic build' })).body.version,
    2,
  );
  // Proposed only: the old revision stays in force.
  assert.equal((await startRun('local')).body.modelConfig.version, 1);
  assert.equal((await decide('local', 2, 'approve', 'admin')).status, 403);
  assert.equal((await decide('local', 2)).status, 200);
  const entries = (await registry()).filter(entry => entry.route === 'local');
  assert.deepEqual(
    entries.map(entry => entry.status),
    ['superseded', 'approved'],
  );
  assert.equal((await decide('local', 1, 'reject')).status, 409);
  const after = (await startRun('local')).body;
  assert.equal(after.modelConfig.modelId, 'fake-local-2');
  assert.notEqual(after.configHash, before.configHash);
  const blocked = await infer(before.id);
  assert.equal(blocked.status, 409);
  assert.match(blocked.body.error, /model route changed/i);
  assert.equal((await infer(after.id)).status, 200);
});

// @req M5-2 FR-17
test('revocation stops creation and dispatch immediately and is recorded in the Trail', async () => {
  const run = (await startRun('local')).body;
  const revision = (await registry()).find(entry => entry.route === 'local' && entry.current)!;
  assert.equal((await decide('local', revision.version, 'revoke', 'reviewer', 'wrong-password')).status, 401);
  const revoked = await decide('local', revision.version, 'revoke');
  assert.equal(revoked.status, 200);
  assert.equal(revoked.body.status, 'revoked');
  assert.equal((await startRun('local')).status, 403);
  assert.equal((await infer(run.id)).status, 403);
  assert.ok(
    (await service.c.store.events('demo')).some(
      event => event.type === 'model.revoked' && event.actorId === 'reviewer',
    ),
  );
  assert.equal((await decide('local', revision.version, 'revoke')).status, 409);
  // A fresh revision can restore the route after another independent approval.
  assert.equal((await revise('local', { reason: 'Restore after review' })).body.version, 3);
  assert.equal((await decide('local', 3)).status, 200);
  assert.equal((await startRun('local')).status, 200);
});

// @req M1-3
test('the test route also needs the explicit provider switch', async () => {
  assert.equal((await startRun('test')).status, 200);
  service.c.config.testProvider = false;
  try {
    assert.equal((await startRun('test')).status, 403);
    assert.ok(!(await service.request('GET', '/me', tokens.employee)).body.models.includes('test'));
  } finally {
    service.c.config.testProvider = true;
  }
});

// @req FR-17
test('/me lists approved routes allowed by policy', async () => {
  const me = (await service.request('GET', '/me', tokens.employee)).body;
  assert.ok(me.models.includes('local') && me.models.includes('deepseek'));
  assert.ok(!me.models.includes('rejected-one'));
  const local = me.modelRoutes.find((route: any) => route.route === 'local');
  assert.equal(local.location, 'company-private');
  assert.equal(local.trust, 'operator-attested');
});

// @req M1-7 FR-17
test('the gateway maps model identifiers through the Registry', async () => {
  const headers = { authorization: 'Bearer ' + tokens.employee };
  const models = (await service.app.inject({ method: 'GET', url: '/v1/models', headers })).json();
  const ids = models.data.map((model: any) => model.id);
  assert.ok(ids.includes('deepseek-flash') && ids.includes('fake-local-2'));
  assert.ok(!ids.includes('pin-test'));
  const chat = (model: string) =>
    service.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers,
      payload: { model, messages: [{ role: 'user', content: 'Synthetic hello' }] },
    });
  assert.equal((await chat('unregistered-model')).statusCode, 403);
  assert.equal((await chat('pin-test')).statusCode, 403);
  const reply = await chat('fake-local-2');
  assert.equal(reply.statusCode, 200);
  assert.match(reply.json().choices[0].message.content, /Synthetic local reply/);
});

// @req INV-08
test('registry views and the Trail carry no secret material', async () => {
  const hosted = await propose({
    route: 'hosted-two',
    location: 'hosted',
    trust: 'provider-contract',
    endpoint: 'https://models.example.test/v1',
    credentialRef: 'hosted-two',
    inputPricePerMillion: 1,
    outputPricePerMillion: 2,
  });
  assert.equal(hosted.status, 200);
  const text = JSON.stringify(await registry()) + JSON.stringify(await service.c.store.events('demo'));
  assert.ok(!text.includes(service.password));
  assert.ok(!/"password"/.test(text));
  assert.match(text, /"credentialRef":"hosted-two"/);
});

// @req FR-17 M5-1
test('environment variables never override an existing Registry entry', async () => {
  const before = JSON.stringify(await registry());
  await seedRegistry(service.c.store, demoScope, {
    PIN_LOCAL_ENDPOINT: 'http://127.0.0.1:1/v1',
    PIN_LOCAL_MODEL: 'env-model',
    PIN_LOCAL_APPROVED: '1',
  });
  assert.equal(JSON.stringify(await registry()), before);
});

// @req INV-08 FR-17
test('an environment-seeded local route can reference a server-side credential by name', async () => {
  const scope = { workspace: 'env-credential-check', tenant: demoScope.tenant };
  await seedRegistry(service.c.store, scope, {
    PIN_LOCAL_ENDPOINT: 'http://127.0.0.1:1/v1',
    PIN_LOCAL_MODEL: 'env-model',
    PIN_LOCAL_CREDENTIAL_REF: 'spark-litellm',
  });
  const revision = (await service.c.store.list('model-revision', scope)).find(rev => rev.route === 'local');
  assert.equal(revision?.credentialRef, 'spark-litellm');
});

// @req FR-17 INV-01
test('a later-provisioned workspace never inherits the PIN_LOCAL_APPROVED shortcut', async () => {
  const scope = { workspace: 'env-shortcut-check', tenant: demoScope.tenant };
  await seedRegistry(service.c.store, scope, {
    PIN_LOCAL_ENDPOINT: 'http://127.0.0.1:1/v1',
    PIN_LOCAL_MODEL: 'env-model',
    PIN_LOCAL_APPROVED: '1',
  });
  const local = (await service.c.store.list('model', scope)).find(head => head.route === 'local');
  assert.equal(local?.versions[1].status, 'proposed');
  assert.equal(local?.approvedVersion ?? null, null);
});
