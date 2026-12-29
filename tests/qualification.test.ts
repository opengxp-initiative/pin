import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { TestService } from './harness.ts';
import { annex22, passingCase, Qualifier } from './qualification-support.ts';
import { demoScope } from '../apps/server/src/store.ts';
import { toResolved } from '../apps/server/src/registry-model.ts';
import { configDigest, engineVersion } from '../apps/server/src/qualification-config.ts';
import { jsonDigest } from '../apps/server/src/manifest-digest.ts';
import { QualificationRunner } from '../apps/server/src/qualification-runner.ts';
import { PinEngine, PinLoopEngine } from '@pin/runtime-pi';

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
  q = new Qualifier(service, tokens, service.password);
});
after(async () => {
  await service.close();
});

const propose = async (extra: Record<string, unknown> = {}) => {
  const created = await q.call('admin', 'POST', '/usecases', {
    name: 'Synthetic SOP completeness',
    classification: 'controlled-assistance',
    rationale: 'Presence checking of synthetic SOP sections only.',
    reviewers: ['reviewer'],
    retentionDays: 3650,
    reason: 'Register synthetic use case',
    password: service.password,
    annex22: annex22(),
    ...extra,
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  return created.body;
};
const approvedUsecase = async () => {
  const usecase = await propose();
  return { id: usecase.id as string, version: await q.qualifyAndApprove(usecase.id) };
};
const startRun = (extra: Record<string, unknown> = {}) =>
  q.call('employee', 'POST', '/runs', {
    mode: 'documents',
    model: 'test',
    preset: 'completeness',
    input: 'Synthetic run',
    ...extra,
  });

// @req FR-08
test('approval of a controlled use case refuses while Annex 22 fields are missing', async () => {
  const bare = await propose({ annex22: undefined });
  const refused = await q.decide(bare.id, 1);
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /Annex 22 record incomplete/);
  assert.match(refused.body.error, /intended use/);
  const noTestData = await propose();
  assert.match((await q.decide(noTestData.id, 1)).body.error, /missing independent test data/);
  const critical = await propose({ annex22: annex22(undefined, { gmpCriticality: 'critical' }) });
  const set = await q.freeze(critical.id);
  const version = await q.reference(critical.id, [set.id]);
  assert.match((await q.decide(critical.id, version)).body.error, /non-critical GMP uses/);
  const triggers = { triggers: ['model-change'], intervalMonths: 12 };
  const noPeriodic = await propose({ annex22: annex22([set.id], { reassessment: triggers }) });
  assert.match((await q.decide(noPeriodic.id, 1)).body.error, /must include config-change, periodic/);
  const foreignSet = await propose({ annex22: annex22([set.id]) });
  assert.match((await q.decide(foreignSet.id, 1)).body.error, /not a frozen test set of this use case/);
  const ordinary = await propose({ classification: 'ordinary', annex22: undefined });
  assert.equal((await q.decide(ordinary.id, 1)).status, 200);
});

// @req FR-08 M5-4 M2-5
test('freezing a test set needs a session, fresh authentication and a reason, and is recorded', async () => {
  const usecase = await propose();
  const body = { usecaseId: usecase.id, name: 'Frozen', cases: [passingCase], reason: 'Freeze cases' };
  assert.equal((await q.call('admin', 'POST', '/testsets', body)).status, 400);
  assert.equal((await q.call('admin', 'POST', '/testsets', { ...body, password: 'wrong-password' })).status, 401);
  assert.equal((await q.call('employee', 'POST', '/testsets', { ...body, password: service.password })).status, 403);
  const bad = { ...passingCase, checks: { regex: '(a+)+$' } };
  const refused = await q.call('admin', 'POST', '/testsets', { ...body, cases: [bad], password: service.password });
  assert.equal(refused.status, 400);
  const frozen = await q.freeze(usecase.id);
  const events = await service.c.store.events('demo');
  assert.ok(events.some(e => e.type === 'testset.frozen' && e.data.id === frozen.id && !e.data.password));
});

// @req M5-4 FR-08
test('a qualification result is bound to the exact revision, configuration and criteria digests', async () => {
  const usecase = await propose();
  const set = await q.freeze(usecase.id);
  const version = await q.reference(usecase.id, [set.id]);
  const { run, view } = await q.run(usecase.id, version);
  assert.equal(run.status, 'completed');
  assert.equal(run.verdict, 'pass');
  const result = view.results.find((r: any) => r.id === run.resultIds[0]);
  const revision = await service.c.store.get('model-revision', 'model-rev:test:v1', demoScope);
  assert.equal(result.revisionId, 'model-rev:test:v1');
  assert.equal(
    result.configDigest,
    configDigest(toResolved(revision!), 'documents', 'completeness', service.c.config.runtimeEngine),
  );
  assert.equal(result.criteriaDigest, jsonDigest(annex22().acceptanceCriteria));
  assert.equal(result.testsetDigest, set.digest);
  assert.deepEqual(
    result.criteria.map((c: any) => c.passed),
    [true, true],
  );
  const stored = await service.c.store.get('evaluation', result.id, demoScope);
  await assert.rejects(service.c.store.put('evaluation', { ...stored, verdict: 'fail' }, demoScope), /protected/);
  const types = (await service.c.store.events('demo', run.id)).map(e => e.type);
  for (const type of ['qualification.started', 'model.attempt', 'qualification.result', 'qualification.completed'])
    assert.ok(types.includes(type), type);
});

// @req FR-08 INV-01
test('a failing case fails the acceptance criteria; starting a run needs authority and a bound route', async () => {
  const usecase = await propose();
  const failing = { ...passingCase, input: 'Synthetic SOP covers purpose, scope and batch release.' };
  const set = await q.freeze(usecase.id, [failing]);
  const version = await q.reference(usecase.id, [set.id]);
  const { run, view } = await q.run(usecase.id, version);
  assert.equal(run.verdict, 'fail');
  assert.equal(view.results[0].metrics['forbidden-phrase-violations'], 1);
  const start = (who: string, extra: Record<string, unknown> = {}) =>
    q.call(who, 'POST', `/usecases/${usecase.id}/qualification/runs`, {
      version,
      route: 'test',
      routeVersion: 1,
      reason: 'Qualify',
      password: service.password,
      ...extra,
    });
  assert.equal((await start('employee')).status, 403);
  assert.equal((await start('admin', { password: 'wrong-password' })).status, 401);
  assert.equal((await start('admin', { route: 'deepseek' })).status, 409);
  assert.equal((await start('admin', { routeVersion: 9 })).status, 404);
});

// @req FR-08 M2-4
test('use-case approval waits for passing results reviewed by a second person', async () => {
  const usecase = await propose();
  const set = await q.freeze(usecase.id);
  const version = await q.reference(usecase.id, [set.id]);
  const before = await q.decide(usecase.id, version);
  assert.equal(before.status, 409);
  assert.match(before.body.error, /awaiting test results .*\(passing result\)/);
  const { run } = await q.run(usecase.id, version);
  assert.match((await q.decide(usecase.id, version)).body.error, /\(second-person review\)/);
  assert.equal((await q.review(run.resultIds[0], 'admin')).status, 403, 'the runner cannot review');
  assert.equal((await q.review(run.resultIds[0], 'employee')).status, 403);
  const review = await q.review(run.resultIds[0]);
  assert.equal(review.status, 200);
  assert.equal(review.body.meaning, 'results reviewed');
  assert.equal((await q.review(run.resultIds[0])).status, 409);
  assert.equal((await q.decide(usecase.id, version)).status, 200);
  const versions = (await q.call('admin', 'GET', `/usecases/${usecase.id}/qualification`)).body.versions;
  assert.deepEqual(
    versions.map((v: any) => v.status),
    ['superseded', 'approved'],
  );
});

// @req FR-09 M5-2
test('controlled runs and their dispatch re-check the qualified configuration', async () => {
  const usecase = await approvedUsecase();
  const wrongPreset = await startRun({ usecaseId: usecase.id, preset: 'general' });
  assert.equal(wrongPreset.status, 409);
  assert.match(wrongPreset.body.error, /qualified for documents runs with the completeness preset/);
  const run = await startRun({ usecaseId: usecase.id });
  assert.equal(run.status, 200, JSON.stringify(run.body));
  // Records that bypass creation (or predate a change) are still stopped at dispatch.
  const stale = { ...run.body, id: 'stale-' + randomBytes(4).toString('hex'), preset: 'general' };
  await service.c.store.put('run', stale, demoScope);
  const infer = await q.call('employee', 'POST', `/runs/${stale.id}/infer`, { input: 'Check it' });
  assert.equal(infer.status, 409);
  assert.match(infer.body.error, /completeness preset/);
  const queued = { ...stale, id: 'queued-' + randomBytes(4).toString('hex'), status: 'queued' };
  await service.c.store.put('run', queued, demoScope);
  const actor = await service.c.auth.actor({ headers: { authorization: 'Bearer ' + tokens.employee } } as any);
  await service.runs.execute(queued.id, actor);
  const settled = await service.c.store.get('run', queued.id, demoScope);
  assert.equal(settled!.status, 'failed');
  assert.match(settled!.error, /completeness preset/);
});

// @req FR-09
test('a new model revision is approved only after bound use cases are re-run and reviewed on it', async () => {
  const usecase = await approvedUsecase();
  const proposed = await q.call('admin', 'POST', '/models/test/revisions', {
    provenance: 'Synthetic test stream, second build; no inference.',
    reason: 'New synthetic build',
    password: service.password,
  });
  assert.equal(proposed.status, 200, JSON.stringify(proposed.body));
  const status = (await q.call('admin', 'GET', '/models/change-control')).body;
  const pending = status.find((row: any) => row.route === 'test' && row.version === 2);
  assert.ok(pending.awaiting.some((a: any) => a.usecaseId === usecase.id));
  const decide = () =>
    q.call('reviewer', 'POST', '/models/test/decision', {
      decision: 'approve',
      expectedVersion: 2,
      reason: 'Reviewed build',
      password: service.password,
    });
  const refused = await decide();
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /Model revision test v2 is awaiting test results for/);
  const affected = new Map<string, number>(pending.awaiting.map((a: any) => [a.usecaseId, a.usecaseVersion]));
  const { run } = await q.run(usecase.id, usecase.version, 2);
  assert.match((await decide()).body.error, /second-person review/);
  assert.equal((await q.review(run.resultIds[0])).status, 200);
  affected.delete(usecase.id);
  for (const [id, version] of affected) await q.runAndReview(id, version, 2);
  assert.equal((await decide()).status, 200);
  const next = await startRun({ usecaseId: usecase.id });
  assert.equal(next.status, 200, JSON.stringify(next.body));
  assert.equal(next.body.modelConfig.version, 2);
});

// @req FR-08 M2-6
test('the qualification pack (JSON, HTML, PDF) verifies against the Trail and detects tampering', async () => {
  const usecase = await approvedUsecase();
  const pack = await q.call('admin', 'GET', `/usecases/${usecase.id}/qualification-pack`);
  assert.equal(pack.status, 200);
  const bundle = pack.body;
  assert.match(bundle.html, /Qualification pack · Synthetic SOP completeness/);
  assert.equal(Buffer.from(bundle.pdfBase64, 'base64').subarray(0, 5).toString(), '%PDF-');
  assert.ok(bundle.manifest.results.length && bundle.manifest.reviews.length && bundle.manifest.trail.length);
  const verify = (candidate: unknown) =>
    q.call('reviewer', 'POST', '/qualification-packs/verify', { bundle: candidate });
  const ok = (await verify(bundle)).body;
  assert.equal(ok.valid, true, JSON.stringify(ok.issues));
  assert.equal(ok.pdfChecked, true);
  const tampered = structuredClone(bundle);
  tampered.manifest.versions.at(-1).annex22.intendedUse = 'Batch release decisions.';
  assert.ok((await verify(tampered)).body.issues.includes('Manifest integrity mismatch'));
  const html = { ...bundle, html: bundle.html.replace('non-critical', 'critical') };
  assert.ok((await verify(html)).body.issues.includes('Readable page does not match the manifest'));
  const pdf = { ...bundle, pdfBase64: Buffer.from('%PDF-1.7 forged').toString('base64') };
  assert.ok((await verify(pdf)).body.issues.includes('PDF does not match the manifest'));
  const shortened = structuredClone(bundle);
  shortened.manifest.trail.pop();
  assert.ok((await verify(shortened)).body.issues.includes('Missing or altered Trail references'));
  const events = await service.c.store.events('demo');
  assert.ok(
    events.some(e => e.type === 'qualification.pack-exported' && e.data.manifestDigest === bundle.manifestDigest),
  );
});

// @req FR-08
test('test sets and results export for Inspect AI and promptfoo', async () => {
  const usecase = await approvedUsecase();
  const exported = (await q.call('admin', 'GET', `/usecases/${usecase.id}/qualification-export`)).body;
  const [sample] = exported.testsets[0].inspectJsonl
    .trim()
    .split('\n')
    .map((line: string) => JSON.parse(line));
  assert.equal(sample.input, passingCase.input);
  assert.equal(sample.target, passingCase.expected);
  assert.deepEqual(
    exported.testsets[0].promptfooTests[0].assert.map((a: any) => a.type),
    ['icontains', 'icontains', 'not-icontains'],
  );
  const row = JSON.parse(exported.resultsJsonl.trim().split('\n')[0]);
  assert.match(row.revisionId, /^model-rev:test:v/);
  assert.equal(row.score.passed, true);
});

// @req FR-08 INV-01
test('qualification records stay inside their workspace', async () => {
  const usecase = await approvedUsecase();
  const view = (await q.call('admin', 'GET', `/usecases/${usecase.id}/qualification`)).body;
  const bundle = (await q.call('admin', 'GET', `/usecases/${usecase.id}/qualification-pack`)).body;
  const betaPassword = randomBytes(12).toString('hex');
  const created = await q.call('admin', 'POST', '/workspaces', {
    id: 'qual-beta',
    name: 'Qualification beta',
    adminId: 'qual-beta-admin',
    adminName: 'Beta Administrator',
    adminPassword: betaPassword,
    reason: 'Isolation check',
    password: service.password,
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const beta = await service.login('qual-beta-admin', betaPassword);
  const call = (method: string, path: string, body?: unknown) => service.request(method, path, beta, body);
  const confirm = { reason: 'Outsider attempt', password: betaPassword };
  assert.equal((await call('GET', `/usecases/${usecase.id}/qualification`)).status, 404);
  const run = { version: usecase.version, route: 'test', routeVersion: 1, ...confirm };
  assert.equal((await call('POST', `/usecases/${usecase.id}/qualification/runs`, run)).status, 404);
  assert.equal((await call('POST', `/qualification-results/${view.results[0].id}/review`, confirm)).status, 404);
  assert.equal((await call('GET', `/usecases/${usecase.id}/qualification-pack`)).status, 404);
  assert.equal((await call('GET', `/usecases/${usecase.id}/qualification-export`)).status, 404);
  assert.equal((await call('POST', '/qualification-packs/verify', { bundle })).status, 404);
  const freeze = { usecaseId: usecase.id, name: 'Foreign', cases: [passingCase], ...confirm };
  assert.equal((await call('POST', '/testsets', freeze)).status, 404);
  const models = (await call('GET', '/models/change-control')).body;
  assert.ok(!JSON.stringify(models).includes(usecase.id));
});

// @req INV-03
test('a run cut off by a restart is marked interrupted and never resumed', async () => {
  const run = {
    id: 'qual-' + randomBytes(4).toString('hex'),
    workspace: 'demo',
    usecaseId: 'x',
    usecaseVersion: 1,
    route: 'test',
    revisionId: 'model-revision:test:1',
    revisionVersion: 1,
    configDigest: 'synthetic',
    criteriaDigest: 'synthetic',
    testsetIds: [],
    status: 'running',
    startedBy: 'admin',
    reason: 'Synthetic interrupted run',
    startedAt: new Date().toISOString(),
    resultIds: [],
  };
  await service.c.store.put('qualification-run', run, demoScope);
  await new QualificationRunner(service.c).recover();
  assert.equal((await service.c.store.get('qualification-run', run.id, demoScope))!.status, 'interrupted');
  const events = await service.c.store.events('demo', run.id);
  assert.deepEqual(
    events.map(e => e.type),
    ['qualification.interrupted'],
  );
});

// @req INV-15 FR-25
test('qualification cases run on the engine their configuration digest names', () => {
  const engineOf = () => (new QualificationRunner(service.c) as any).engine;
  const previous = service.c.config.runtimeEngine;
  assert.ok(engineOf() instanceof PinEngine);
  service.c.config.runtimeEngine = 'pin';
  try {
    assert.match(engineVersion(service.c.config.runtimeEngine), /loop/);
    assert.ok(engineOf() instanceof PinLoopEngine, 'results would name the Pin loop but be produced by Pi');
  } finally {
    service.c.config.runtimeEngine = previous;
  }
});
