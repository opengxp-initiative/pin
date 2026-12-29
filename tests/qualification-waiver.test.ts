import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { TestService } from './harness.ts';
import { annex22, Qualifier } from './qualification-support.ts';
import { demoScope } from '../apps/server/src/store.ts';
import { revisionId } from '../apps/server/src/registry-model.ts';

let service: TestService;
let tokens: Record<string, string>;
let q: Qualifier;

before(async () => {
  service = await TestService.start();
  tokens = {
    admin: await service.login('admin'),
    employee: await service.login('employee'),
    reviewer: await service.login('reviewer'),
  };
  await service.enableTestModel(tokens.admin);
  const user = service.c.auth.newHuman(
    { id: 'wanda', name: 'Wanda QA', role: 'employee', password: service.password },
    demoScope,
  );
  await service.c.store.put('user', user, demoScope);
  const assigned = await q0('PUT', '/users/wanda/roles', 'admin', {
    roles: ['qa'],
    reason: 'QA duty for waivers',
    password: service.password,
  });
  assert.equal(assigned.status, 200, JSON.stringify(assigned.body));
  tokens.qa = await service.login('wanda');
  q = new Qualifier(service, tokens, service.password);
});
after(() => service.close());

const q0 = (method: string, path: string, who: string, body?: unknown) =>
  service.request(method, path, tokens[who], body);

/** A controlled use case with a referenced test set and one qualification run (not reviewed). */
async function unreviewedUsecase(runner = 'admin') {
  const created = await q.call('admin', 'POST', '/usecases', {
    name: 'Synthetic waiver case',
    classification: 'controlled-assistance',
    rationale: 'Presence checking of synthetic SOP sections only.',
    reviewers: ['reviewer'],
    retentionDays: 3650,
    reason: 'Register synthetic use case',
    password: service.password,
    annex22: annex22(),
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const id = created.body.id as string;
  const testset = await q.freeze(id);
  const version = await q.reference(id, [testset.id]);
  await q.run(id, version, undefined, 'test', runner);
  const routeVersion = await q.currentVersion('test');
  return { id, version, testsetId: testset.id as string, revisionId: revisionId('test', routeVersion) };
}

const waive = (who: string, u: Awaited<ReturnType<typeof unreviewedUsecase>>, extra: Record<string, unknown> = {}) =>
  q.call(who, 'POST', `/usecases/${u.id}/qualification/waivers`, {
    usecaseVersion: u.version,
    revisionId: u.revisionId,
    testsetId: u.testsetId,
    reason: 'Results were checked against the frozen cases by QA outside Pin',
    password: service.password,
    ...extra,
  });

// @req INV-15 FR-09
test('a QA waiver replaces the reviewed passing result, once, and the pack shows it prominently', async () => {
  const u = await unreviewedUsecase();
  const blocked = await q.decide(u.id, u.version);
  assert.equal(blocked.status, 409);
  assert.match(blocked.body.error, /second-person review/);

  for (const who of ['admin', 'reviewer', 'employee']) {
    const denied = await waive(who, u);
    assert.equal(denied.status, 403, `${who}: ${JSON.stringify(denied.body)}`);
  }
  assert.equal((await waive('qa', u, { password: 'wrong-password' })).status, 401);
  assert.equal((await waive('qa', u, { reason: 'short' })).status, 400);
  assert.equal((await waive('qa', u, { testsetId: 'not-in-the-version' })).status, 409);
  assert.equal((await q.decide(u.id, u.version)).status, 409, 'refused attempts leave change control unchanged');

  const waived = await waive('qa', u);
  assert.equal(waived.status, 200, JSON.stringify(waived.body));
  assert.equal(waived.body.evaluationType, 'qualification-waiver');
  assert.equal(waived.body.waivedBy, 'wanda');
  assert.equal(waived.body.resultsAtWaiver.length, 1);
  assert.equal((await waive('qa', u)).status, 409, 'one waiver per test set and configuration');

  const events = (await service.c.store.events(demoScope.workspace)).filter(e => e.type === 'qualification.waived');
  assert.ok(events.some(e => e.data.id === waived.body.id && e.actorId === 'wanda'));

  const approved = await q.decide(u.id, u.version);
  assert.equal(approved.status, 200, JSON.stringify(approved.body));

  const view = (await q.call('admin', 'GET', `/usecases/${u.id}/qualification`)).body;
  assert.equal(view.waivers.length, 1);
  const pack = (await q.call('admin', 'GET', `/usecases/${u.id}/qualification-pack`)).body;
  assert.equal(pack.manifest.waivers.length, 1);
  assert.match(pack.html, /class="waivers"/);
  assert.match(pack.html, /not reviewed/);
  const verified = await q.call('admin', 'POST', '/qualification-packs/verify', { bundle: pack });
  assert.equal(verified.body.valid, true, JSON.stringify(verified.body));
});

// @req INV-15 FR-09
test('the person who ran the tests cannot waive them, even holding the QA duty', async () => {
  const assigned = await q0('PUT', '/users/reviewer/roles', 'admin', {
    roles: ['qa'],
    reason: 'Temporary QA duty',
    password: service.password,
  });
  assert.equal(assigned.status, 200, JSON.stringify(assigned.body));
  try {
    const u = await unreviewedUsecase('reviewer');
    const refused = await waive('reviewer', u);
    assert.equal(refused.status, 403);
    assert.match(refused.body.error, /ran the tests/);
    assert.equal((await waive('qa', u)).status, 200, 'a different QA person may');
  } finally {
    await q0('PUT', '/users/reviewer/roles', 'admin', { roles: [], reason: 'Revert', password: service.password });
  }
});

// @req INV-15 FR-09
test('a waiver does not carry to another test set digest or another use case', async () => {
  const a = await unreviewedUsecase();
  const b = await unreviewedUsecase();
  assert.equal((await waive('qa', a)).status, 200);
  const blocked = await q.decide(b.id, b.version);
  assert.equal(blocked.status, 409, 'the waiver was for another use case');
  assert.equal((await waive('qa', { ...a, id: b.id })).status, 409, 'a test set of another use case is refused');
});
