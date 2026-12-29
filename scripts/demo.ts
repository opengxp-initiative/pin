import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import type { Event, Proposal, Run, Source } from '@pin/core';
import { TestService } from '../tests/harness.ts';
import { Demo } from './demo/api.ts';
import { seedUsecase } from './demo/seed-usecase.ts';
import { documents } from './demo/seed-work.ts';

const stop = new AbortController();
const interrupt = () => stop.abort();

process.once('SIGINT', interrupt);
process.once('SIGTERM', interrupt);
try {
  await runDemo();
} catch (error) {
  process.exitCode = stop.signal.aborted ? 130 : 1;
  console.error(stop.signal.aborted ? 'Demo interrupted.' : error instanceof Error ? error.message : 'Demo failed.');
} finally {
  process.off('SIGINT', interrupt);
  process.off('SIGTERM', interrupt);
}

async function runDemo() {
  console.log('Pin · Controlled document review');
  stage(1, 'Open a disposable workspace');
  const service = await startService();
  try {
    const { auth, store } = service.c;
    const demo = new Demo(service.request.bind(service), service.password, { auth, store, notifier: service.notifier });
    const policy = await demo.as('admin', 'GET', '/policy');
    await demo.as('admin', 'PUT', '/policy', demo.confirm({ ...policy, models: ['test'] }));
    const profile = await demo.as('employee', 'GET', '/me');
    assert.deepEqual(profile.models, ['test'], 'The disposable workspace must allow only the synthetic test route.');
    detail('Local PostgreSQL · synthetic test route only');

    stage(2, 'Approve the use case');
    const usecaseId = await seedUsecase(demo);
    detail(`Synthetic SOP review · use case ${short(usecaseId)}`);
    detail('Frozen test set passed and a separate reviewer approved the use case.');

    stage(3, 'Check a synthetic document');
    const { run, source, proposal } = await checkDocument(demo, usecaseId);

    stage(4, 'Review the exact draft');
    await approveDraft(demo, proposal);

    stage(5, 'Verify the Trail evidence');
    await verifyEvidence(demo, run, source);
  } finally {
    await service.close();
  }
  stage(6, 'Clean up');
  detail('Disposable workspace and artifacts removed. Paid model calls 0.');
}

async function checkDocument(demo: Demo, usecaseId: string) {
  const run: Run = await demo.as('employee', 'POST', '/runs', {
    mode: 'documents',
    model: 'test',
    preset: 'completeness',
    usecaseId,
    input: 'Check the completeness of the synthetic gowning training record.',
  });
  const name = documents.training;
  const raw = await readFile(new URL(`../deploy/demo-fixtures/${name}`, import.meta.url));
  const source: Source = await demo.as('employee', 'POST', `/runs/${run.id}/sources`, {
    name,
    rawBase64: raw.toString('base64'),
  });
  const report: { findings: { section: string; status: string }[]; proposal: Proposal } = await demo.as(
    'employee',
    'POST',
    `/runs/${run.id}/analyze`,
    { destination: 'completeness-review.md' },
  );
  const present = report.findings.filter(finding => finding.status === 'present');
  const missing = report.findings.filter(finding => finding.status === 'missing');
  assert.deepEqual(
    missing.map(finding => finding.section),
    ['references'],
  );
  assert.equal(report.proposal.status, 'pending');
  detail(`Run ${short(run.id)} · retained ${source.name} · SHA-256 ${short(source.digest)}`);
  detail(`${present.length}/${report.findings.length} checklist sections found. Missing ${missing[0].section}.`);
  detail(`Staged ${report.proposal.destination} for review · proposal ${short(report.proposal.id)}`);
  return { run, source, proposal: report.proposal };
}

async function approveDraft(demo: Demo, proposal: Proposal) {
  const path = `/proposals/${proposal.id}/decision`;
  const decision = demo.confirm({
    decision: 'approve',
    digest: proposal.digest,
    destination: proposal.destination,
    reason: 'Reviewed the synthetic checklist findings against the retained source',
    approvalMeaning: 'Reviewed the exact draft',
  });
  const author = await demo.call('POST', path, await demo.token('employee'), decision);
  assert.equal(author.status, 403, 'The submitter must be refused approval.');
  const reviewer = await demo.call('POST', path, await demo.token('reviewer'), { ...decision, digest: '0'.repeat(64) });
  assert.equal(reviewer.status, 409, 'Review must reject a different artifact digest.');
  const approved: Proposal = await demo.as('reviewer', 'POST', path, decision);
  assert.equal(approved.status, 'approved');
  assert.equal(approved.reviewedBy, 'reviewer');
  detail('The API refused approval by the submitter and refused a changed draft digest.');
  detail(`Reviewer approved the exact draft · SHA-256 ${short(approved.digest)}`);
}

async function verifyEvidence(demo: Demo, run: Run, source: Source) {
  const bundle = await demo.as('employee', 'GET', `/runs/${run.id}/evidence`);
  const checked = await demo.as('employee', 'POST', '/evidence/verify', { bundle });
  assert(checked.valid && checked.trustedCheckpointMatch && checked.retainedExportMatch, 'Evidence must verify.');
  assert.equal(bundle.manifest.commands.length, 0, 'The tour only stages and reviews the draft.');
  const events: Event[] = bundle.manifest.events;
  const trail = ['source.retained', 'document.completeness', 'gate.approved'].map(type => {
    const event = events.find(record => record.type === type);
    assert(event, `Evidence is missing ${type}.`);
    return `#${event.seq} ${event.type}`;
  });

  const altered = structuredClone(bundle);
  const artifact = altered.contents.find((content: { id: string }) => content.id === source.id);
  assert(artifact, 'The evidence bundle must include the retained source.');
  artifact.rawBase64 = Buffer.from('Altered synthetic source').toString('base64');
  const rejected = await demo.as('employee', 'POST', '/evidence/verify', { bundle: altered });
  assert.equal(rejected.valid, false, 'The verifier must reject altered source bytes.');

  detail(trail.join(' · '));
  detail(
    `Verified ${bundle.contents.length} artifacts against checkpoint #${bundle.manifest.checkpoint.seq} · manifest ${short(bundle.manifestDigest)}`,
  );
  detail('The verifier rejected a copy with changed source bytes.');
}

async function startService() {
  // Forward test database settings only. The harness binds to loopback and generates fresh credentials.
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('PIN_') && key !== 'PIN_TEST_ENV_FILE' && key !== 'PIN_TEST_DB_PORT') delete process.env[key];
  }
  process.env.PIN_TEST_ENV_FILE ??= 'secrets/local.env';
  process.env.PIN_TEST_DB_PORT ??= '55433';
  try {
    return await TestService.start();
  } catch {
    throw new Error(
      'Could not start the disposable Pin service. Check the local PostgreSQL test connection and setup.',
    );
  }
}

function stage(number: number, title: string) {
  stop.signal.throwIfAborted();
  console.log(`\n${number}  ${title}`);
}

function detail(text: string) {
  console.log(`   ${text}`);
}

function short(value: string) {
  return `${value.slice(0, 10)}…`;
}
