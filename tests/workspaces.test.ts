import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { TestService } from './harness.ts';
import { demoScope, digest, type Scope } from '../apps/server/src/store.ts';
import { Webhooks } from '../apps/server/src/webhooks.ts';
import { provision, secretsOf, type Resources, type Side } from './workspace-support.ts';

const price = { inputPricePerMillion: 0.3, outputPricePerMillion: 1.2 };
const betaPassword = randomBytes(12).toString('hex');
let service: TestService;
let a: Side, b: Side;
let ra: Resources, rb: Resources;
let scopeB: Scope;
let created: any;

const call = (method: string, path: string, token?: string, body?: unknown) =>
  service.request(method, path, token, body);
const denied = (status: number) => status === 403 || status === 404;
const leaks = (body: unknown, secrets: string[]) => secrets.filter(secret => JSON.stringify(body).includes(secret));

before(async () => {
  service = await TestService.start();
  const adminA = await service.login('admin');
  await service.enableTestModel(adminA);
  created = await call('POST', '/workspaces', adminA, {
    id: 'beta',
    name: 'Beta workspace',
    adminId: 'beta-admin',
    adminName: 'Beta Administrator',
    adminPassword: betaPassword,
    reason: 'Provision an isolated workspace for tests',
    password: service.password,
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  scopeB = await service.c.store.requireScope('beta');
  // No API creates employees yet; workspace B's employee is written to the store directly.
  const employee = service.c.auth.newHuman(
    { id: 'beta-employee', name: 'Beta Employee', role: 'employee', password: betaPassword },
    scopeB,
  );
  await service.c.store.put('user', employee, scopeB);
  const adminB = await service.login('beta-admin', betaPassword);
  await service.enableTestModel(adminB, betaPassword);
  a = {
    name: 'demo',
    admin: adminA,
    employee: await service.login('employee'),
    reviewer: await service.login('reviewer'),
    adminPassword: service.password,
    reviewerPassword: service.password,
    reviewerId: 'reviewer',
  };
  b = {
    name: 'beta',
    admin: adminB,
    employee: await service.login('beta-employee', betaPassword),
    reviewer: adminB,
    adminPassword: betaPassword,
    reviewerPassword: betaPassword,
    reviewerId: 'beta-admin',
  };
  ra = await provision(service, a, 'ALPHA-' + randomBytes(6).toString('hex'));
  rb = await provision(service, b, 'BETA-' + randomBytes(6).toString('hex'));
});
after(async () => {
  await service.close();
});

// @req INV-01 M5-1 INV-08
test('workspace provisioning is admin-only, reauthenticated, validated and never echoes the password', async () => {
  const body = {
    id: 'gamma',
    name: 'Gamma',
    adminId: 'gamma-admin',
    adminName: 'Gamma Admin',
    adminPassword: randomBytes(12).toString('hex'),
    reason: 'Provision another workspace',
    password: service.password,
  };
  assert.equal((await call('POST', '/workspaces', undefined, body)).status, 401);
  assert.equal((await call('POST', '/workspaces', a.employee, body)).status, 403);
  assert.equal((await call('POST', '/workspaces', a.reviewer, body)).status, 403);
  assert.equal((await call('POST', '/workspaces', a.admin, { ...body, password: 'wrong-password' })).status, 401);
  assert.equal((await call('POST', '/workspaces', a.admin, { ...body, adminPassword: '15-characters!!' })).status, 400);
  assert.equal((await call('POST', '/workspaces', a.admin, { ...body, tenant: 'other-org' })).status, 400);
  assert.equal((await call('POST', '/workspaces', a.admin, { ...body, id: 'beta' })).status, 409);
  assert.equal((await call('POST', '/workspaces', a.admin, { ...body, id: 'demo' })).status, 409);
  assert.equal((await call('POST', '/workspaces', a.admin, { ...body, adminId: 'admin' })).status, 409);
  assert.equal((await call('POST', '/workspaces', a.admin, { ...body, adminId: 'beta-admin' })).status, 409);
  assert.equal(created.body.tenant, 'demo-org');
  assert.equal(created.body.admin.workspace, 'beta');
  assert.ok(!JSON.stringify(created.body).includes(betaPassword));
  assert.equal(
    (await call('POST', '/auth/login', undefined, { username: 'beta-admin', password: service.password })).status,
    401,
  );
  const ok = await call('POST', '/workspaces', a.admin, body);
  assert.equal(ok.status, 200);
  assert.ok(!JSON.stringify(ok.body).includes(body.adminPassword));
});

// @req INV-01
test('a new workspace starts with its own policy, Registry and use case defaults', async () => {
  const policyB = (await call('GET', '/policy', b.admin)).body;
  assert.equal(policyB.version, 2); // the test helper enabled the test route once
  assert.ok(policyB.models.includes('test'));
  const routes = (await call('GET', '/models/registry', b.admin)).body.map((r: any) => `${r.route}:${r.status}`);
  assert.deepEqual(routes.sort(), ['deepseek:approved', 'test:approved']);
  const usecases = (await call('GET', '/usecases', b.admin)).body.filter((u: any) => u.id === 'synthetic-documents');
  assert.equal(usecases.length, 1);
  assert.deepEqual(usecases[0].reviewers, ['beta-admin']);
  assert.equal(usecases[0].workspace, 'beta');
});

// @req M0-1 INV-01
test('every list shows a workspace only its own records', async () => {
  const listings = (side: Side, own: Resources) =>
    [
      ['/conversations', side.employee, own.conversationId],
      ['/usecases', side.admin, own.usecaseId],
      ['/webhooks', side.admin, own.webhookId],
    ] as const;
  for (const [side, own, other] of [
    [a, ra, rb],
    [b, rb, ra],
  ] as const) {
    for (const [path, token, ownId] of listings(side, own)) {
      const body = (await call('GET', path, token)).body;
      assert.ok(JSON.stringify(body).includes(ownId), `${side.name} sees its own ${path}`);
      assert.deepEqual(leaks(body, secretsOf(other)), [], `${side.name} ${path}`);
    }
    for (const [path, token] of [
      ['/testsets', side.employee],
      ['/fixture/records', side.employee],
      ['/models/registry', side.admin],
      ['/webhooks/deliveries', side.admin],
      ['/budget/reservations', side.admin],
      ['/reviews', side.reviewer],
      ['/trail', side.employee],
      ['/trail', side.admin],
      ['/policy', side.admin],
      ['/me', side.employee],
    ] as const) {
      const response = await call('GET', path, token);
      assert.equal(response.status, 200, path);
      assert.deepEqual(leaks(response.body, secretsOf(other)), [], `${side.name} ${path}`);
    }
  }
  assert.equal((await call('GET', '/fixture/records', b.employee)).body.length, 0);
  assert.ok((await call('GET', '/fixture/records', a.employee)).body.length > 0);
});

// Each request names a resource that belongs to `owner`, with credentials of `attacker`.
function attacks(attacker: Side, mine: Resources, owner: Resources) {
  const decision = {
    decision: 'approve',
    digest: 'x',
    destination: 'draft.md',
    reason: 'Attempted cross-workspace approval',
    password: attacker.reviewerPassword,
    approvalMeaning: 'None',
  };
  const reviewReq = { reason: 'Attempted cross-workspace change', password: attacker.adminPassword };
  return [
    ['GET', `/conversations/${owner.conversationId}`, attacker.employee],
    ['GET', `/runs/${owner.runId}`, attacker.employee],
    ['GET', `/runs/${owner.runId}`, attacker.reviewer],
    ['GET', `/runs/${owner.runId}/events`, attacker.employee],
    ['GET', `/runs/${owner.runId}/events/stream`, attacker.employee],
    ['GET', `/runs/${owner.runId}/events/stream`, attacker.reviewer],
    ['POST', `/runs/${owner.runId}/search`, attacker.employee, { query: 'draft' }],
    ['GET', `/sources/${owner.sourceId}`, attacker.employee],
    ['POST', `/runs/${owner.runId}/sources`, attacker.employee, { name: 'planted.txt', text: 'planted' }],
    ['POST', `/runs/${owner.runId}/analyze`, attacker.employee, {}],
    ['POST', `/runs/${owner.runId}/cancel`, attacker.employee, {}],
    ['POST', `/runs/${owner.runId}/infer`, attacker.employee, { input: 'x' }],
    ['POST', `/runs/${owner.runId}/apps/lookup`, attacker.employee, { recordId: 'SYN-001' }],
    [
      'POST',
      `/runs/${owner.runId}/proposals`,
      attacker.employee,
      { kind: 'document', content: 'x', destination: 'x.md' },
    ],
    ['GET', `/proposals/${owner.proposalId}`, attacker.employee],
    ['GET', `/proposals/${owner.proposalId}`, attacker.reviewer],
    ['POST', `/proposals/${owner.proposalId}/decision`, attacker.reviewer, decision],
    ['POST', `/proposals/${owner.deviceProposalId}/execute`, mine.deviceToken, {}],
    ['POST', `/proposals/${owner.proposalId}/execute`, attacker.employee, {}],
    ['GET', `/commands/${owner.commandId}`, attacker.employee],
    ['GET', `/commands/${owner.commandId}`, attacker.reviewer],
    ['POST', `/commands/${owner.commandId}/reconcile`, attacker.employee, {}],
    ['POST', `/commands/${owner.commandId}/reconcile`, mine.deviceToken, { status: 'failed' }],
    ['POST', `/commands/${owner.commandId}/receipt`, mine.deviceToken, { status: 'failed' }],
    ['GET', `/runs/${owner.runId}/evidence`, attacker.employee],
    ['GET', `/runs/${owner.runId}/evidence`, attacker.reviewer],
    ['POST', '/evidence/verify', attacker.reviewer, { bundle: owner.bundle }],
    ['POST', '/evidence/verify', attacker.employee, { bundle: owner.bundle }],
    ['DELETE', `/delegations/${owner.delegationId}`, attacker.employee],
    ['GET', `/devices/${owner.deviceId}/grants/${owner.grantId}`, mine.deviceToken],
    ['DELETE', `/devices/${owner.deviceId}/grants/${owner.grantId}`, mine.deviceToken],
    ['POST', `/devices/${owner.deviceId}/grants`, mine.deviceToken, { label: 'x' }],
    ['POST', `/usecases/${owner.usecaseId}/revisions`, attacker.admin, { ...reviewReq, name: 'Renamed by outsider' }],
    [
      'POST',
      `/usecases/${owner.usecaseId}/decision`,
      attacker.admin,
      { ...reviewReq, decision: 'approve', expectedVersion: 1 },
    ],
    [
      'POST',
      '/runs',
      attacker.employee,
      { mode: 'chat', model: 'test', preset: 'general', input: 'x', conversationId: owner.conversationId },
    ],
    [
      'POST',
      '/runs',
      attacker.employee,
      { mode: 'documents', model: 'test', preset: 'completeness', input: 'x', usecaseId: owner.usecaseId },
    ],
    [
      'POST',
      '/evaluations',
      attacker.reviewer,
      {
        runId: owner.runId,
        testsetId: 'none',
        caseIndex: 0,
        outcome: 'pass',
        reason: 'outsider',
        password: attacker.reviewerPassword,
      },
    ],
    ['GET', `/budget/reservations`, attacker.admin],
  ] as [string, string, string, unknown?][];
}

// @req M0-1 INV-01
test('credentials of one workspace cannot read or act on the resources of the other, and errors leak nothing', async () => {
  for (const [attacker, mine, owner, ownerSide] of [
    [a, ra, rb, b],
    [b, rb, ra, a],
  ] as const) {
    const secrets = [
      ...secretsOf(owner),
      ...Object.values(ownerSide).filter(v => v.length > 8 && v !== ownerSide.name),
    ];
    for (const [method, path, token, body] of attacks(attacker, mine, owner)) {
      const response = await call(method, path, token, body);
      if (path === '/budget/reservations') {
        assert.equal(response.status, 200);
        assert.deepEqual(response.body, []);
        continue;
      }
      assert.ok(denied(response.status), `${attacker.name} ${method} ${path} returned ${response.status}`);
      assert.deepEqual(leaks(response.body, secrets), [], `${attacker.name} ${method} ${path} leaked`);
    }
    // The owner's state is untouched by every attempt above.
    assert.equal((await call('GET', `/proposals/${owner.proposalId}`, ownerSide.reviewer)).body.status, 'pending');
    assert.equal((await call('GET', `/commands/${owner.commandId}`, ownerSide.employee)).body.status, 'executing');
    assert.equal((await call('GET', `/runs/${owner.runId}`, ownerSide.employee)).body.sources.length, 1);
  }
});

// @req INV-01
test('Registry, policy and use cases are separate per workspace', async () => {
  const route = {
    route: 'beta-only',
    modelId: 'beta-model',
    endpoint: 'http://127.0.0.1:9/v1',
    location: 'test',
    trust: 'none',
    provenanceKind: 'owned-artifact',
    provenance: 'Synthetic isolation route that is never contacted.',
    dataLocation: 'In-process only',
    reason: 'Register synthetic route',
    password: betaPassword,
  };
  assert.equal((await call('POST', '/models', b.admin, route)).status, 200);
  const outsider = { reason: 'Attempted cross-workspace change', password: service.password };
  assert.equal(
    (
      await call('POST', '/models/beta-only/decision', a.admin, {
        ...outsider,
        decision: 'approve',
        expectedVersion: 1,
      })
    ).status,
    404,
  );
  assert.equal(
    (await call('POST', '/models/beta-only/revisions', a.admin, { ...outsider, modelId: 'other' })).status,
    404,
  );
  assert.ok(!JSON.stringify((await call('GET', '/models/registry', a.admin)).body).includes('beta-only'));
  assert.equal(
    (await call('POST', '/models', a.admin, { ...route, password: service.password })).status,
    200,
    'the same route key is free in workspace A',
  );
  const policy = (await call('GET', '/policy', b.admin)).body;
  const changed = await call('PUT', '/policy', b.admin, {
    ...policy,
    localOnly: true,
    reason: 'Isolate this workspace to private routes',
    password: b.adminPassword,
  });
  assert.equal(changed.status, 200);
  assert.equal((await call('GET', '/policy', a.admin)).body.localOnly, false);
  assert.equal(
    (await call('POST', '/runs', b.employee, { mode: 'chat', model: 'test', preset: 'general', input: 'x' })).status,
    403,
  );
  assert.equal(
    (await call('POST', '/runs', a.employee, { mode: 'chat', model: 'test', preset: 'general', input: 'x' })).status,
    200,
  );
  assert.equal(
    (
      await call('PUT', '/policy', b.admin, {
        ...changed.body,
        localOnly: false,
        reason: 'Restore the test route',
        password: b.adminPassword,
        version: changed.body.version,
      })
    ).status,
    200,
  );
});

// @req INV-01
test('the store never selects a record by id alone', async () => {
  const { store } = service.c;
  const run = (await store.get('run', ra.runId, demoScope))!;
  assert.equal(await store.get('run', ra.runId, scopeB), undefined);
  assert.equal(await store.get('run', ra.runId, { workspace: 'demo', tenant: 'other-org' }), undefined);
  await assert.rejects(store.put('run', { ...run, status: 'failed' }, { workspace: 'demo', tenant: 'other-org' }));
  assert.equal((await store.get('run', ra.runId, demoScope))?.status, run.status);
  assert.ok(!(await store.list('run', scopeB)).some(r => r.id === ra.runId));
  const everywhere = await store.listAcrossWorkspaces('run');
  assert.ok(everywhere.some(r => r.workspace === 'demo') && everywhere.some(r => r.workspace === 'beta'));
  assert.equal(await store.locate('credential', digest('not-a-token')), undefined);
});

// @req INV-11 INV-01
test('budget admission is global while reservations are scoped to their workspace', async () => {
  const { c, runs } = service;
  const actorB = { id: 'beta-employee', workspace: 'beta', tenant: scopeB.tenant };
  const actorA = { id: 'employee', workspace: 'demo', tenant: demoScope.tenant };
  await c.budget.reserve(
    { id: 'beta-held', runId: rb.runId, inputTokensBound: 1000, outputTokensBound: 1000 },
    actorB,
    price,
  );
  await assert.rejects(
    c.budget.reserve(
      { id: 'alpha-held', runId: ra.runId, inputTokensBound: 1000, outputTokensBound: 1000 },
      actorA,
      price,
    ),
    /active or interrupted/,
  );
  const row = (await c.store.pool.query(`SELECT workspace,tenant FROM reservations WHERE id='beta-held'`)).rows[0];
  assert.deepEqual(row, { workspace: 'beta', tenant: scopeB.tenant });
  assert.deepEqual((await call('GET', '/budget/reservations', a.admin)).body, []);
  assert.deepEqual(
    (await call('GET', '/budget/reservations', b.admin)).body.map((r: any) => r.id),
    ['beta-held'],
  );
  const reconcile = {
    actualUsd: 0.01,
    basis: 'synthetic invoice',
    reason: 'Attempted cross-workspace reconcile',
    password: service.password,
  };
  assert.equal((await call('POST', '/budget/reservations/beta-held/reconcile', a.admin, reconcile)).status, 404);
  const summary = (await call('GET', '/budget', b.employee)).body;
  assert.equal(summary.ceilingUsd, 4.5);
  assert.ok(summary.reservedUsd > 0 && summary.workspace.reservedUsd === summary.reservedUsd);
  assert.equal((await call('GET', '/budget', a.employee)).body.workspace.reservedUsd, 0);
  assert.equal(
    (await call('GET', '/budget', a.employee)).body.reservedUsd,
    summary.reservedUsd,
    'the ceiling is global',
  );
});

// @req INV-07 M5-5
test('background recovery and sweeps handle workspace B and write to its own Trail', async () => {
  const { c, runs } = service;
  const { store } = c;
  const delivered = async (scope: Scope) => (await store.list('delivery', scope)).some(d => d.status === 'delivered');
  for (let i = 0; i < 150 && !((await delivered(demoScope)) && (await delivered(scopeB))); i++)
    await new Promise(resolve => setTimeout(resolve, 100));
  assert.ok(
    (await delivered(demoScope)) && (await delivered(scopeB)),
    'the webhook worker delivered in both workspaces',
  );
  for (const [res, scope] of [
    [ra, demoScope],
    [rb, scopeB],
  ] as const) {
    await store.put('run', { ...(await store.get('run', res.chatId, scope))!, status: 'running' }, scope);
  }
  const stuck = {
    id: 'beta-stuck-command',
    proposalId: rb.deviceProposalId,
    runId: rb.runId,
    workspace: 'beta',
    status: 'executing',
  };
  await store.put('command', stuck, scopeB);
  await store.put('command', { ...(await store.get('command', rb.commandId, scopeB))!, expiresAt: 0 }, scopeB);
  await service.commands.sweep();
  assert.equal((await store.get('command', rb.commandId, scopeB))?.status, 'uncertain');
  assert.equal(
    (await store.get('command', ra.commandId, demoScope))?.status,
    'executing',
    'a live command in workspace A is not expired',
  );
  const delivery = (await store.list('delivery', scopeB))[0];
  assert.ok(delivery, 'workspace B received a webhook delivery');
  await store.put('delivery', { ...delivery, status: 'dispatching', attempts: 1 }, scopeB);
  await new Webhooks(c).recover();
  assert.equal((await store.get('delivery', delivery.id, scopeB))?.status, 'pending');
  await service.simulateCrash();
  for (const [res, scope] of [
    [ra, demoScope],
    [rb, scopeB],
  ] as const) {
    assert.equal((await store.get('run', res.chatId, scope))?.status, 'interrupted');
    assert.equal((await store.get('command', res.commandId, scope))?.status, 'uncertain');
  }
  assert.equal((await store.get('command', 'beta-stuck-command', scopeB))?.status, 'uncertain');
  const types = async (workspace: string) =>
    (await store.events(workspace)).filter(e => e.actorId === 'service').map(e => e.type);
  for (const workspace of ['demo', 'beta']) {
    const seen = await types(workspace);
    for (const type of ['run.interrupted', 'command.uncertain']) assert.ok(seen.includes(type), `${workspace} ${type}`);
  }
  assert.ok((await types('beta')).includes('budget.uncertain'), 'the held reservation of B became uncertain in B');
  assert.ok(!(await types('demo')).includes('budget.uncertain'));
  assert.equal((await call('GET', `/runs/${rb.chatId}`, b.employee)).body.run.status, 'interrupted');
});

// @req INV-11 INV-01 M1-5
test('only the owning workspace reconciles an uncertain reservation, and spend is reported per workspace', async () => {
  const reconcile = (password: string) => ({
    actualUsd: 0.01,
    basis: 'synthetic invoice',
    reason: 'Reconcile synthetic usage',
    password,
  });
  assert.equal(
    (await call('POST', '/budget/reservations/beta-held/reconcile', a.admin, reconcile(service.password))).status,
    404,
  );
  assert.equal(
    (await call('POST', '/budget/reservations/beta-held/reconcile', b.admin, reconcile(betaPassword))).status,
    200,
  );
  const global = (await call('GET', '/budget', a.employee)).body;
  assert.equal(global.spentUsd, 0.01);
  assert.equal(global.workspace.spentUsd, 0);
  assert.equal((await call('GET', '/budget', b.employee)).body.workspace.spentUsd, 0.01);
  const actorA = { id: 'employee', workspace: 'demo', tenant: demoScope.tenant };
  await service.c.budget.reserve(
    { id: 'alpha-held', runId: ra.runId, inputTokensBound: 1000, outputTokensBound: 1000 },
    actorA,
    price,
  );
  assert.ok(
    (await call('GET', '/budget', b.employee)).body.reservedUsd > 0,
    'A admission is visible in the shared total',
  );
  assert.equal((await call('GET', '/budget', b.employee)).body.workspace.reservedUsd, 0);
});

// @req INV-07 INV-08 M0-3
test('each workspace keeps its own intact Trail chain and no secret reaches storage', async () => {
  const { store } = service.c;
  for (const workspace of ['demo', 'beta']) {
    const events = await store.events(workspace);
    let previous = '0'.repeat(64);
    for (const event of events) {
      assert.equal(event.prevHash, previous);
      assert.equal(event.hash, digest(previous + '\n' + event.payload));
      assert.equal(JSON.parse(event.payload).workspace, workspace);
      previous = event.hash;
    }
  }
  const genesis = (await store.events('beta'))[0];
  assert.deepEqual(
    [genesis.type, genesis.actorId, genesis.prevHash],
    ['workspace.created', 'bootstrap', '0'.repeat(64)],
  );
  const alpha = (await store.events('demo')).find(e => e.type === 'workspace.created' && e.data.workspaceId === 'beta');
  assert.equal(alpha?.actorId, 'admin');
  assert.ok(!JSON.stringify(alpha).includes(betaPassword));
  const stored = await service.c.store.pool.query(
    `SELECT (SELECT count(*) FROM events WHERE payload_text LIKE '%'||$1||'%') + (SELECT count(*) FROM records WHERE data::text LIKE '%'||$1||'%') AS n`,
    [betaPassword],
  );
  assert.equal(Number(stored.rows[0].n), 0);
  for (const [token, other] of [
    [a.admin, rb],
    [b.admin, ra],
  ] as const) {
    assert.deepEqual(leaks((await call('GET', '/trail?limit=500', token)).body, secretsOf(other)), []);
  }
});
