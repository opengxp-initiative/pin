// Configurable model limits: Registry validation, frozen manifests, explicit window refusal and budget bounds.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { TestService } from './harness.ts';
import { untilTerminal } from './workspace-support.ts';
import { toResolved } from '../apps/server/src/registry-model.ts';
import { fakeCompletions } from '@pin/runtime-pi/testing';

let service: TestService;
let tokens: Record<string, string>;
let fake: Awaited<ReturnType<typeof fakeCompletions>>;

before(async () => {
  fake = await fakeCompletions([{ text: 'Synthetic capped reply.' }]);
  service = await TestService.start();
  tokens = {
    admin: await service.login('admin'),
    employee: await service.login('employee'),
    reviewer: await service.login('reviewer'),
  };
  await service.enableTestModel(tokens.admin);
});
after(async () => {
  await service.close();
  await fake.close();
});

const route = (extra: Record<string, unknown> = {}) => ({
  route: 'capped',
  modelId: 'fake-capped',
  endpoint: fake.endpoint,
  location: 'company-private',
  trust: 'operator-attested',
  provenanceKind: 'mutable-alias',
  provenance: 'Synthetic loopback endpoint for limit checks',
  dataLocation: 'Test host loopback',
  reason: 'Register a route with explicit limits',
  password: service.password,
  ...extra,
});
const propose = (extra: Record<string, unknown> = {}) => service.request('POST', '/models', tokens.admin, route(extra));
const registry = async () =>
  (await service.request('GET', '/models/registry', tokens.admin)).body as Array<Record<string, any>>;
const run = (body: Record<string, unknown>) =>
  service.request('POST', '/runs', tokens.employee, { mode: 'chat', model: 'test', preset: 'general', ...body });

// @req FR-18
test('seeded routes carry documented limits; the test route keeps the previous values', async () => {
  const byRoute = Object.fromEntries((await registry()).map(entry => [entry.route, entry]));
  assert.equal(byRoute.test.contextWindowTokens, 32768);
  assert.equal(byRoute.test.maxOutputTokens, 1024);
  assert.equal(byRoute.deepseek.contextWindowTokens, 1_000_000);
  assert.equal(byRoute.deepseek.maxOutputTokens, 8192);
  assert.equal(byRoute.deepseek.maxInputTokens, 131072);
});

// @req FR-18
test('limits are validated with sane bounds and must leave room for input', async () => {
  const bad = [
    { contextWindowTokens: 100 },
    { contextWindowTokens: 3_000_000 },
    { contextWindowTokens: 32768.5 },
    { maxOutputTokens: 32768, contextWindowTokens: 32768 },
    { maxOutputTokens: 500_000 },
    { contextWindowTokens: 8192, maxOutputTokens: 4096, maxInputTokens: 5000 },
    { maxInstructionTokens: 40000 },
    { contextWindowTokens: 8192, maxOutputTokens: 1024, maxInputTokens: 2048, maxInstructionTokens: 2048 },
  ];
  for (const change of bad) assert.equal((await propose(change)).status, 400, JSON.stringify(change));
});

// @req FR-18 INV-02
test('an approved revision freezes its limits into the run manifest and the configuration digest', async () => {
  const proposed = await propose({ contextWindowTokens: 65536, maxOutputTokens: 2048, maxInstructionTokens: 8192 });
  assert.equal(proposed.status, 200, JSON.stringify(proposed.body));
  assert.equal(proposed.body.maxInputTokens, null);
  const decision = { decision: 'approve', reason: 'Checked limits', password: service.password };
  const approve = (version: number) =>
    service.request('POST', '/models/capped/decision', tokens.reviewer, { ...decision, expectedVersion: version });
  assert.equal((await approve(1)).status, 200);
  const policy = (await service.request('GET', '/policy', tokens.admin)).body;
  policy.models.push('capped');
  const allowed = await service.request('PUT', '/policy', tokens.admin, {
    ...policy,
    reason: 'Allow capped route',
    password: service.password,
  });
  assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
  const first = (await run({ model: 'capped', input: 'Synthetic question' })).body;
  assert.equal(first.modelConfig.maxOutputTokens, 2048);
  assert.equal(first.configManifest.parameters.maxOutputTokens, 2048);
  assert.equal(first.configManifest.parameters.maxInputTokens, 65536 - 2048);
  assert.match(first.configManifest.prompt, /within 2048 tokens/);
  assert.equal((await untilTerminal(service, tokens.employee, first.id)).status, 'completed');
  // Invariant 11: the admitted attempt and the provider request use the configured cap.
  const attempt = (await service.c.store.events('demo', first.id)).find(event => event.type === 'model.attempt')!;
  assert.equal(JSON.parse(attempt.payload).data.outputTokensBound, 2048);
  assert.equal(fake.requests.at(-1)!.max_tokens, 2048);

  const lowered = (await run({ model: 'capped', input: 'Synthetic question', maxOutputTokens: 300 })).body;
  assert.equal(lowered.configManifest.parameters.maxOutputTokens, 300);
  const raised = (await run({ model: 'capped', input: 'Synthetic question', maxOutputTokens: 9000 })).body;
  assert.equal(raised.configManifest.parameters.maxOutputTokens, 2048, 'a request never raises the route cap');

  const revised = await service.request('POST', '/models/capped/revisions', tokens.admin, {
    maxOutputTokens: 4096,
    reason: 'Allow longer drafts',
    password: service.password,
  });
  assert.equal(revised.status, 200);
  assert.equal((await approve(2)).status, 200);
  const second = (await run({ model: 'capped', input: 'Synthetic question' })).body;
  assert.equal(second.configManifest.parameters.maxOutputTokens, 4096);
  assert.notEqual(second.configHash, first.configHash);
});

// @req FR-18
test('input over the route window is refused explicitly, before a run is recorded', async () => {
  const before = (await service.c.store.list('run', { workspace: 'demo', tenant: 'demo-org' } as never)).length;
  const refused = await run({ input: 'Synthetic paragraph. '.repeat(6000) });
  assert.equal(refused.status, 413);
  assert.match(refused.body.error, /input limit of 31744 tokens.*Nothing was cut or sent/);
  const after = (await service.c.store.list('run', { workspace: 'demo', tenant: 'demo-org' } as never)).length;
  assert.equal(after, before);
});

// @req FR-18
test('sources that overflow the window are refused rather than silently cut', async () => {
  const created = await service.request('POST', '/runs', tokens.employee, {
    mode: 'documents',
    model: 'test',
    preset: 'completeness',
    input: 'Check completeness',
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const id = created.body.id;
  for (const name of ['a.txt', 'b.txt'])
    assert.equal(
      (
        await service.request('POST', `/runs/${id}/sources`, tokens.employee, {
          name,
          text: 'Synthetic section text. '.repeat(2500),
        })
      ).status,
      200,
    );
  const refused = await service.request('POST', `/runs/${id}/infer`, tokens.employee, { input: 'Check it' });
  assert.equal(refused.status, 413);
  assert.match(refused.body.error, /Input with selected sources is about \d+ tokens/);
  const stored = (await service.request('GET', `/runs/${id}`, tokens.employee)).body.run;
  assert.equal(stored.inferenceAdmittedAt, undefined);
});

// @req FR-18 FR-19
test('agent output caps may lower but never raise the route cap; instructions must fit the route', async () => {
  const content = {
    name: 'Capped summariser',
    description: 'Summarises synthetic text briefly',
    instructions: 'Answer with one short synthetic summary.',
    model: 'test',
    mode: 'chat',
    reason: 'Propose capped agent',
    password: service.password,
  };
  const higher = await service.request('POST', '/agents', tokens.admin, { ...content, maxOutputTokens: 4096 });
  assert.equal(higher.status, 400);
  assert.match(higher.body.error, /exceeds the route's approved cap of 1024/);
  const long = await service.request('POST', '/agents', tokens.admin, { ...content, instructions: 'x'.repeat(20000) });
  assert.equal(long.status, 413);
  assert.match(long.body.error, /instruction limit of 4096 tokens/);
  const agent = (await service.request('POST', '/agents', tokens.admin, { ...content, maxOutputTokens: 256 })).body;
  const decided = await service.request('POST', `/agents/${agent.id}/decision`, tokens.reviewer, {
    decision: 'approve',
    expectedVersion: 1,
    reason: 'Reviewed',
    password: service.password,
  });
  assert.equal(decided.status, 200);
  const started = await service.request('POST', `/agents/${agent.id}/runs`, tokens.employee, { input: 'Summarise' });
  assert.equal(started.body.configManifest.parameters.maxOutputTokens, 256);
});

// @req FR-18 INV-02
test('revisions stored before limits existed resolve to the limits that were enforced then', () => {
  const legacy = toResolved({ id: 'model-rev:old:v1', route: 'old', version: 1 });
  assert.equal(legacy.contextWindowTokens, 32768);
  assert.equal(legacy.maxOutputTokens, 1024);
  assert.equal(legacy.maxInputTokens, null);
  assert.equal(legacy.maxInstructionTokens, 4096);
});

// @req FR-18 INV-11
test('budget reservation prices the configured output cap as its worst case (invariant 11)', async () => {
  const created = (await run({ input: 'Synthetic budget check' })).body;
  await untilTerminal(service, tokens.employee, created.id);
  const actor = { id: 'employee', workspace: 'demo', tenant: 'demo-org' } as never;
  const price = { inputPricePerMillion: 0.3, outputPricePerMillion: 1.2, credentialRef: 'deepseek' };
  const attempt = { id: 'cap-attempt', runId: created.id, inputTokensBound: 10000, outputTokensBound: 8192 };
  await service.c.budget.reserve(attempt, actor, price);
  const row = (await service.c.store.pool.query('SELECT amount FROM reservations WHERE id=$1', ['cap-attempt']))
    .rows[0];
  assert.ok(Math.abs(Number(row.amount) - ((10000 * 0.3 + 8192 * 1.2) / 1e6) * 2) < 1e-9);
  const usage = { input: 10, output: 10 };
  await service.c.budget.settle({ id: 'cap-attempt', outcome: 'completed', usage }, actor, price);
});

// @req FR-18 INV-11
test('an engine that reserves less output than the frozen cap is stopped before dispatch', async () => {
  const original = service.runs.engine;
  service.runs.engine = {
    run: async (input: any, callbacks: any) => {
      const attempt = { id: 'under', runId: input.runId, model: input.model, turn: 1 };
      await callbacks.onAttempt({ ...attempt, inputTokensBound: 5000, outputTokensBound: 10 });
      throw new Error('dispatch must not be reached');
    },
  };
  try {
    const created = (await run({ input: 'Synthetic under-reservation' })).body;
    const done = await untilTerminal(service, tokens.employee, created.id);
    assert.equal(done.status, 'failed');
    assert.match(done.error, /below the frozen cap/);
  } finally {
    service.runs.engine = original;
  }
});
