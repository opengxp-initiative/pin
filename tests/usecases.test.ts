import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { TestService } from './harness.ts';
import { demoScope } from '../apps/server/src/store.ts';
import { annex22, Qualifier } from './qualification-support.ts';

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
after(async () => {
  await service.close();
});

const proposeBody = (extra: Record<string, unknown> = {}) => ({
  name: 'Synthetic SOP completeness',
  classification: 'controlled-assistance',
  rationale: 'Presence checking of synthetic SOP sections only.',
  reviewers: ['reviewer'],
  retentionDays: 3650,
  reason: 'Register new synthetic use case',
  password: service.password,
  annex22: annex22(),
  ...extra,
});
const decision = (who: string, id: string, version: number, outcome = 'approve', password = service.password) =>
  service.request('POST', `/usecases/${id}/decision`, tokens[who], {
    decision: outcome,
    expectedVersion: version,
    reason: 'Reviewed scope and exclusions',
    password,
  });
const startRun = (who: string, extra: Record<string, unknown> = {}) =>
  service.request('POST', '/runs', tokens[who], {
    mode: 'documents',
    model: 'test',
    preset: 'completeness',
    input: 'Synthetic run',
    ...extra,
  });
const propose = async (extra: Record<string, unknown> = {}) =>
  (await service.request('POST', '/usecases', tokens.admin, proposeBody(extra))).body;
/** Controlled use cases are approved through the Annex 22 flow, so their approved version is 2. */
const approved = async (extra: Record<string, unknown> = {}) => {
  const proposed = await propose(extra);
  if (proposed.classification === 'ordinary') {
    assert.equal((await decision('reviewer', proposed.id, 1)).status, 200);
    return proposed;
  }
  const version = await new Qualifier(service, tokens, service.password).qualifyAndApprove(proposed.id);
  return { ...proposed, version };
};

// @req FR-08 INV-01
test('proposals require valid reviewers and an admin session', async () => {
  const created = await service.request('POST', '/usecases', tokens.admin, proposeBody());
  assert.equal(created.status, 200);
  assert.equal(created.body.status, 'proposed');
  assert.equal(created.body.version, 1);
  assert.equal(created.body.proposedBy, 'admin');
  assert.equal(
    (await service.request('POST', '/usecases', tokens.admin, proposeBody({ reviewers: ['employee'] }))).status,
    400,
  );
  assert.equal(
    (await service.request('POST', '/usecases', tokens.admin, proposeBody({ reviewers: ['ghost'] }))).status,
    400,
  );
  assert.equal((await service.request('POST', '/usecases', tokens.admin, proposeBody({ reviewers: [] }))).status, 400);
  assert.equal((await service.request('POST', '/usecases', tokens.reviewer, proposeBody())).status, 403);
  assert.equal(
    (await service.request('POST', '/usecases', tokens.admin, proposeBody({ password: 'wrong-password' }))).status,
    401,
  );
});

// @req M2-4 M2-5 FR-08
test('the proposer cannot approve; a different reviewer must reauthenticate with a reason', async () => {
  const proposed = await propose();
  const qualifier = new Qualifier(service, tokens, service.password);
  const version = await qualifier.reference(proposed.id, [(await qualifier.freeze(proposed.id)).id]);
  await qualifier.runAndReview(proposed.id, version);
  assert.equal((await decision('admin', proposed.id, version)).status, 403);
  assert.equal((await decision('employee', proposed.id, version)).status, 403);
  assert.equal((await decision('reviewer', proposed.id, version, 'approve', 'wrong-password')).status, 401);
  assert.equal((await decision('reviewer', proposed.id, version + 1)).status, 409);
  const decided = await decision('reviewer', proposed.id, version);
  assert.equal(decided.status, 200);
  assert.equal(decided.body.status, 'approved');
  assert.equal(decided.body.decidedBy, 'reviewer');
  assert.equal((await decision('reviewer', proposed.id, version)).status, 409);
  const events = await service.c.store.events('demo');
  const event = events.filter(e => e.type === 'usecase.approved').at(-1)!;
  assert.equal(event.actorId, 'reviewer');
});

// @req INV-02 FR-08
test('runs bind the approved use case version and derive reviewers from it', async () => {
  const usecase = await approved({ reviewers: ['reviewer', 'admin'] });
  const run = (await startRun('employee', { usecaseId: usecase.id })).body;
  assert.equal(run.usecaseId, usecase.id);
  assert.equal(run.usecaseVersion, usecase.version);
  assert.deepEqual(run.reviewers.sort(), ['admin', 'reviewer']);
  assert.deepEqual(run.configManifest.usecase, {
    id: usecase.id,
    version: usecase.version,
    classification: 'controlled-assistance',
  });
  const asReviewer = (await startRun('reviewer', { usecaseId: usecase.id })).body;
  assert.deepEqual(asReviewer.reviewers, ['admin']);
  assert.equal(asReviewer.configHash, run.configHash);
  const seeded = (await startRun('employee')).body;
  assert.notEqual(seeded.configHash, run.configHash);
});

// @req FR-08
test('runs default to the seeded use case and reject use cases on chat', async () => {
  const run = (await startRun('employee')).body;
  assert.equal(run.usecaseId, 'synthetic-documents');
  assert.equal(run.usecaseVersion, 1);
  const chat = await service.request('POST', '/runs', tokens.employee, {
    mode: 'chat',
    model: 'test',
    preset: 'general',
    input: 'Hello',
    usecaseId: 'synthetic-documents',
  });
  assert.equal(chat.status, 400);
});

// @req M1-3 FR-08
test('proposed, rejected, ordinary, unknown and other-workspace use cases cannot back a run', async () => {
  const proposed = await propose();
  assert.equal((await startRun('employee', { usecaseId: proposed.id })).status, 403);
  const rejected = await propose();
  assert.equal((await decision('reviewer', rejected.id, 1, 'reject')).body.status, 'rejected');
  assert.equal((await startRun('employee', { usecaseId: rejected.id })).status, 403);
  const ordinary = await approved({ classification: 'ordinary' });
  assert.equal((await startRun('employee', { usecaseId: ordinary.id })).status, 403);
  assert.equal((await startRun('employee', { usecaseId: 'missing' })).status, 404);
  const head = {
    id: 'foreign',
    workspace: 'other',
    latestVersion: 1,
    approvedVersion: 1,
    versions: { 1: { status: 'approved' } },
  };
  const revision = {
    id: 'usecase:foreign:v1',
    usecaseId: 'foreign',
    version: 1,
    workspace: 'other',
    classification: 'controlled-assistance',
    reviewers: ['reviewer'],
  };
  await service.c.store.put('usecase-revision', revision, { workspace: 'other', tenant: 'demo-org' });
  await service.c.store.put('usecase', head, { workspace: 'other', tenant: 'demo-org' });
  assert.equal((await startRun('employee', { usecaseId: 'foreign' })).status, 404);
});

// @req M2-4 INV-04
test('the requester is excluded and a run with no eligible reviewer is rejected', async () => {
  const solo = await approved({ reviewers: ['reviewer'] });
  const blocked = await startRun('reviewer', { usecaseId: solo.id });
  assert.equal(blocked.status, 409);
  assert.match(blocked.body.error, /eligible reviewer/);
  assert.equal((await startRun('employee', { usecaseId: solo.id })).status, 200);
});

// @req M5-1 FR-08
test('a revision leaves the approved version and existing runs untouched until approved', async () => {
  const usecase = await approved();
  const first = (await startRun('employee', { usecaseId: usecase.id })).body;
  const revised = await service.request('POST', `/usecases/${usecase.id}/revisions`, tokens.admin, {
    name: 'Synthetic SOP completeness v2',
    reviewers: ['reviewer', 'admin'],
    reason: 'Broaden reviewers',
    password: service.password,
  });
  assert.equal(revised.status, 200);
  assert.equal(revised.body.version, 3);
  assert.equal(revised.body.status, 'proposed');
  assert.equal(revised.body.classification, 'controlled-assistance');
  const versions = (await service.request('GET', '/usecases', tokens.employee)).body.filter(
    (v: any) => v.id === usecase.id,
  );
  assert.deepEqual(
    versions.map((v: any) => [v.version, v.status]),
    [
      [1, 'superseded'],
      [2, 'approved'],
      [3, 'proposed'],
    ],
  );
  const stillV2 = (await startRun('employee', { usecaseId: usecase.id })).body;
  assert.equal(stillV2.usecaseVersion, 2);
  assert.equal((await decision('admin', usecase.id, 3)).status, 403);
  // Name and reviewers changed; test sets, criteria and configuration did not, so the reviewed results still hold.
  assert.equal((await decision('reviewer', usecase.id, 3)).status, 200);
  const after = (await service.request('GET', '/usecases', tokens.employee)).body.filter(
    (v: any) => v.id === usecase.id,
  );
  assert.deepEqual(
    after.map((v: any) => [v.version, v.status]),
    [
      [1, 'superseded'],
      [2, 'superseded'],
      [3, 'approved'],
    ],
  );
  const next = (await startRun('employee', { usecaseId: usecase.id })).body;
  assert.equal(next.usecaseVersion, 3);
  assert.notEqual(next.configHash, first.configHash);
  const existing = (await service.request('GET', `/runs/${first.id}`, tokens.employee)).body.run;
  assert.equal(existing.usecaseVersion, 2);
  assert.equal(existing.configHash, first.configHash);
});

// @req INV-02 FR-08
test('retained use-case revisions cannot be rewritten', async () => {
  const usecase = await approved();
  const stored = await service.c.store.get('usecase-revision', `usecase:${usecase.id}:v1`, demoScope);
  assert.ok(stored);
  await assert.rejects(
    service.c.store.put('usecase-revision', { ...stored, rationale: 'Silently widened scope.' }, demoScope),
    /protected/,
  );
});
