import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { TestService } from './harness.ts';
import { annex22, Qualifier } from './qualification-support.ts';
import { digest } from '../apps/server/src/store.ts';
import { jsonDigest } from '../apps/server/src/manifest-digest.ts';

// SR-18: verification reads one checkpoint and the run's own events, never the whole decrypted Trail; a pack is
// rendered only when its manifest is one this server exported; structured routes refuse bodies over 1 MiB.

let service: TestService;
let tokens: Record<string, string>;
let q: Qualifier;

before(async () => {
  service = await TestService.start();
  // The notifier and webhooks read the Trail on their own timers; these tests count the Trail reads of one request.
  await service.c.workers.stop('notifier');
  await service.c.workers.stop('webhooks');
  tokens = {
    admin: await service.login('admin'),
    employee: await service.login('employee'),
    reviewer: await service.login('reviewer'),
  };
  await service.enableTestModel(tokens.admin);
  q = new Qualifier(service, tokens, service.password);
});
after(() => service.close());

const call = (who: string, method: string, path: string, body?: unknown) =>
  service.request(method, path, tokens[who], body);

/** Records the `store.events` calls made by `work`; a call without a run id loads the whole workspace Trail. */
async function eventLoads<T>(work: () => Promise<T>) {
  const store = service.c.store;
  const original = store.events;
  const runIds: (string | undefined)[] = [];
  store.events = function (this: typeof store, ...args: Parameters<typeof original>) {
    runIds.push(args[1]);
    return original.apply(this, args);
  } as typeof original;
  try {
    return { value: await work(), runIds };
  } finally {
    store.events = original;
  }
}

async function evidenceBundle() {
  const run = await call('employee', 'POST', '/runs', {
    mode: 'documents',
    model: 'test',
    preset: 'completeness',
    input: 'Synthetic SOP checklist',
  });
  assert.equal(run.status, 200, JSON.stringify(run.body));
  const exported = await eventLoads(() => call('employee', 'GET', `/runs/${run.body.id}/evidence`));
  assert.equal(exported.value.status, 200, JSON.stringify(exported.value.body));
  assert.deepEqual(exported.runIds, [run.body.id], 'export reads only the run events');
  return exported.value.body;
}

// @req INV-07
test('evidence verification reads only the checkpoint and the run events, and still detects tampering', async () => {
  const bundle = await evidenceBundle();
  // Later activity elsewhere in the workspace leaves the checkpoint where it was.
  for (let i = 0; i < 5; i++) await evidenceBundle();
  const verified = await eventLoads(() => call('employee', 'POST', '/evidence/verify', { bundle }));
  assert.equal(verified.value.body.valid, true, JSON.stringify(verified.value.body.issues));
  assert.equal(verified.value.body.trustedCheckpointMatch, true);
  assert.equal(verified.value.body.retainedExportMatch, true);
  assert.deepEqual(verified.runIds, [bundle.manifest.run.id], 'no whole-Trail load');

  const wrongHash = structuredClone(bundle);
  wrongHash.manifest.checkpoint.hash = 'f'.repeat(64);
  wrongHash.manifestDigest = jsonDigest(wrongHash.manifest);
  const refused = (await call('employee', 'POST', '/evidence/verify', { bundle: wrongHash })).body;
  assert.equal(refused.valid, false);
  assert.equal(refused.trustedCheckpointMatch, false);
  assert.ok(refused.issues.includes('Trusted retained checkpoint mismatch'));

  const textSeq = structuredClone(bundle);
  textSeq.manifest.checkpoint.seq = String(bundle.manifest.checkpoint.seq);
  textSeq.manifestDigest = jsonDigest(textSeq.manifest);
  assert.equal(
    (await call('employee', 'POST', '/evidence/verify', { bundle: textSeq })).body.trustedCheckpointMatch,
    false,
  );

  const dropped = structuredClone(bundle);
  dropped.manifest.events.pop();
  dropped.manifestDigest = jsonDigest(dropped.manifest);
  const omission = (await call('employee', 'POST', '/evidence/verify', { bundle: dropped })).body;
  assert.ok(omission.issues.includes('Missing or altered retained run events'));
  assert.ok(omission.issues.includes('Manifest does not match a retained export'));
});

async function exportedPack() {
  const created = await call('admin', 'POST', '/usecases', {
    name: 'Synthetic SR-18 pack',
    classification: 'controlled-assistance',
    rationale: 'Presence checking of synthetic SOP sections only.',
    reviewers: ['reviewer'],
    retentionDays: 3650,
    reason: 'Register synthetic use case',
    password: service.password,
    annex22: annex22(),
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  await q.qualifyAndApprove(created.body.id);
  const pack = await eventLoads(() => call('admin', 'GET', `/usecases/${created.body.id}/qualification-pack`));
  assert.equal(pack.value.status, 200, JSON.stringify(pack.value.body));
  assert.deepEqual(pack.runIds, [], 'pack export does not load the decrypted Trail');
  return pack.value.body;
}

// @req INV-07
test('a pack verifies without loading the Trail, and is rendered only for a retained export', async () => {
  const bundle = await exportedPack();
  const verify = (candidate: unknown) => call('reviewer', 'POST', '/qualification-packs/verify', { bundle: candidate });
  const ok = await eventLoads(() => verify(bundle));
  assert.equal(ok.value.body.valid, true, JSON.stringify(ok.value.body.issues));
  assert.equal(ok.value.body.pdfChecked, true);
  assert.deepEqual(ok.runIds, []);

  const forgedPdf = Buffer.from('%PDF-1.7 forged').toString('base64');
  const tampered = structuredClone(bundle);
  tampered.manifest.limitations = ['Rendered by the server on request'];
  tampered.pdfBase64 = forgedPdf;
  const mismatch = (await verify(tampered)).body;
  assert.equal(mismatch.valid, false);
  assert.equal(mismatch.pdfChecked, false, 'digest mismatch: nothing rendered');
  assert.ok(mismatch.issues.includes('Manifest integrity mismatch'));
  assert.ok(!mismatch.issues.includes('PDF does not match the manifest'));

  // A self-consistent manifest the server never exported is not rendered either.
  const forged = structuredClone(tampered);
  forged.manifestDigest = jsonDigest(forged.manifest);
  const unexported = (await verify(forged)).body;
  assert.equal(unexported.pdfChecked, false);
  assert.equal(unexported.retainedExportMatch, false);
  assert.deepEqual(unexported.issues, ['Manifest does not match a retained export']);

  const pdf = (await verify({ ...bundle, pdfBase64: forgedPdf })).body;
  assert.ok(pdf.issues.includes('PDF does not match the manifest'), 'a retained manifest is still re-rendered');

  const wrongCheckpoint = structuredClone(bundle);
  wrongCheckpoint.manifest.checkpoint.seq += 1;
  assert.equal((await verify(wrongCheckpoint)).body.trustedCheckpointMatch, false);
});

// @req INV-07
test('a structured route refuses a 2 MB body with 413; upload routes accept multi-MB documents', async () => {
  const big = await call('employee', 'POST', '/runs', {
    mode: 'chat',
    preset: 'general',
    input: 'x'.repeat(2 * 1024 * 1024),
  });
  assert.equal(big.status, 413);
  assert.equal(big.body.code, 'PIN_413');
  assert.match(big.body.error, /body is too large/i);

  // The largest legitimate run input (200 000 three-byte characters, about 0.57 MiB) still fits.
  const longest = await call('employee', 'POST', '/runs', {
    mode: 'chat',
    preset: 'general',
    input: '文'.repeat(200000),
  });
  // The test route's small context window refuses it afterwards; the body limit did not.
  assert.doesNotMatch(longest.body.error ?? '', /body is too large/i);
  assert.match(longest.body.error, /input limit/);

  const document = Buffer.from('Synthetic SOP section.\n'.repeat(200000));
  assert.ok(document.length > 4 * 1024 * 1024);
  const extracted = await call('employee', 'POST', '/documents/extract', {
    name: 'large-synthetic-sop.txt',
    rawBase64: document.toString('base64'),
  });
  assert.equal(extracted.status, 200, JSON.stringify(extracted.body).slice(0, 300));
  assert.equal(extracted.body.digest, digest(document));
});
