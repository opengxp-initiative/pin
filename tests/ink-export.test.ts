import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { signerFromPrivateKey, publicKeyPem, keyIdOf } from '@opengxp/ink-format';
import { exportInk, type PinEvidence } from '@pin/core/ink-export';
import { localTsa } from './ink-tsa.ts';

const signer = signerFromPrivateKey(generateKeyPairSync('ed25519').privateKey);
const iq: PinEvidence = {
  kind: 'iq-oq',
  bundle: {
    manifest: {
      verdict: 'pass',
      report: {
        runner: { version: 'pin-qualify/0.1.0' },
        checks: [
          { id: 'IQ-DB', status: 'pass', requirements: ['FR-28'] },
          { id: 'OQ-INFO', status: 'info', requirements: [] },
        ],
      },
    },
  },
};
const run: PinEvidence = {
  kind: 'run',
  bundle: {
    manifest: {
      run: {
        id: 'pin-run',
        actorId: 'author',
        model: 'test',
        modelConfig: { route: 'test', modelId: 'fixture', provenanceKind: 'owned-artifact' },
        configManifest: { engine: 'loop-v1' },
        config: { version: 1 },
      },
      sources: [{ id: 'file' }],
      events: [
        {
          type: 'run.created',
          actorId: 'author',
          payload: JSON.stringify({ provenance: { credentialKind: 'delegated-api', clientId: 'integration' } }),
          data: {},
        },
        {
          type: 'gate.approved',
          actorId: 'reviewer',
          payload: '{}',
          data: { proposalId: 'draft1', digest: 'abc', destination: 'draft.md' },
        },
        { type: 'command.succeeded', actorId: 'author', payload: '{}', data: {} },
        {
          type: 'gate.rejected',
          actorId: 'independent',
          payload: '{}',
          data: { proposalId: 'draft2', digest: 'def', destination: 'draft2.md' },
        },
      ],
    },
  },
};
const audit: PinEvidence = {
  kind: 'audit-review',
  bundle: {
    record: {
      from: new Date(Date.now() - 31 * 86400000).toISOString(),
      to: new Date(Date.now() - 86400000).toISOString(),
      nextDue: new Date(Date.now() + 29 * 86400000).toISOString(),
      conclusion: 'action-required',
      findings: [{ severity: 'deviation', grade: 'critical', text: 'Check access' }],
    },
    proof: {},
  },
};
async function records(input: PinEvidence) {
  const archive = await exportInk(input, signer);
  return [...archive.entries.entries()]
    .filter(([name]) => name.startsWith('records/'))
    .map(([, bytes]) => {
      const envelope = JSON.parse(Buffer.from(bytes).toString());
      return JSON.parse(Buffer.from(envelope.payload, 'base64').toString());
    });
}

// @req FR-06 FR-34
test('Pin exports signed reviews only for decided drafts and never invents passkey approvals', async () => {
  assert.equal(signer.keyId, keyIdOf(signer.publicKey));
  assert.match(signer.keyId, /^ed25519:[0-9a-f]{16}$/);
  const items = await records(run);
  assert.equal(items.length, 3);
  const started = items.find(r => r.predicate.model).predicate;
  assert.deepEqual(started.requestedBy, { kind: 'service', id: 'integration' });
  assert.equal(started.model.id, 'fixture');
  assert.equal(started.runtime.version, 'loop-v1');
  assert.equal(items.filter(x => x.predicate.model).length, 1);
  assert.deepEqual(
    items
      .filter(x => x.predicate.reviewer)
      .map(x => x.predicate.outcome)
      .sort(),
    ['approved', 'rejected'],
  );
  assert.ok(!items.some(x => x.predicateType.includes('approval-signature')));
});
// @req FR-28
test('Informational checks remain in the original document, incomplete OQ cannot become pass', async () => {
  const [first] = await records(iq);
  assert.equal(first.predicate.checks.length, 1);
  assert.equal(first.predicate.verdict, 'pass');
  const incomplete = structuredClone(iq);
  if (incomplete.kind !== 'iq-oq') throw Error();
  incomplete.bundle.manifest.report.checks[0].status = 'not-run';
  const [second] = await records(incomplete);
  assert.equal(second.predicate.verdict, 'fail');
  assert.equal(second.predicate.checks[0].result, 'not-run');
  incomplete.bundle.manifest.report.checks.shift();
  await assert.rejects(exportInk(incomplete, signer), /No qualification checks/);
});
// @req FR-05
test('Periodic reviews preserve the recorded conclusion and content-address the finding', async () => {
  const [review] = await records(audit);
  assert.equal(review.predicate.conclusion, 'action-required');
  assert.equal(review.predicate.findings[0].severity, 'critical');
  assert.match(review.predicate.findings[0].text, /^sha256:/);
  assert.deepEqual(review.predicate.approvals, []);
});
// @req FR-28 FR-34
test(
  'Independent Rust verifier accepts timestamped Pin evidence and refuses a different root or unstamped time',
  { skip: !process.env.INK_GXP_BIN },
  async t => {
    const dir = mkdtempSync(join(tmpdir(), 'pin-ink-test-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const clock = localTsa(dir);
    const root = join(dir, 'key.pem'),
      file = join(dir, 'record.ink');
    writeFileSync(root, publicKeyPem(signer.publicKey));
    const verify = () =>
      spawnSync(process.env.INK_GXP_BIN!, ['verify', file, '--trust-root', root], { encoding: 'utf8' });
    writeFileSync(file, (await exportInk(iq, signer)).bytes);
    assert.equal(verify().status, 3);
    for (const item of [iq, run, audit]) {
      writeFileSync(file, (await exportInk(item, signer, clock)).bytes);
      const result = verify();
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /PASS/);
    }
    const overdue = structuredClone(audit);
    if (overdue.kind !== 'audit-review') throw Error();
    overdue.bundle.record.nextDue = new Date(Date.now() - 60000).toISOString();
    writeFileSync(file, (await exportInk(overdue, signer, clock)).bytes);
    assert.match(verify().stdout, /C-OVERDUE/);
    writeFileSync(file, (await exportInk(run, signer, clock)).bytes);
    writeFileSync(root, publicKeyPem(generateKeyPairSync('ed25519').publicKey));
    assert.notEqual(verify().status, 0);
  },
);
