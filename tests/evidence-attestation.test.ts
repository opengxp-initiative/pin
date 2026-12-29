import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { canonicalJson } from '@pin/core';
import { JCS_SHA256, jsonDigest } from '../apps/server/src/manifest-digest.ts';
import { keyIdOf, sha256, type SignedAnchor } from '../apps/server/src/trail-chain.ts';
import { verifyEvidenceBundle } from '../scripts/verify-trail.ts';
import { authenticateBundle } from '../apps/server/src/attestation.ts';

// Offline authentication of an evidence manifest: only the anchor public key is trusted, never the bundle.
const GENESIS = '0'.repeat(64);
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const checkpointPayload = 'synthetic checkpoint payload';
const checkpoint = { seq: 4, hash: sha256(GENESIS + '\n' + checkpointPayload) };
const content = Buffer.from('synthetic source');

function manifest(version: number, extra: Record<string, unknown> = {}) {
  return {
    version,
    digestScheme: JCS_SHA256,
    erased: false,
    checkpoint,
    run: { id: 'r1', workspace: 'w', status: 'completed' },
    events: [],
    contents: [{ id: 's1', digest: sha256(content) }],
    gaps: [],
    ...extra,
  };
}

function anchorOf(seq: number, hash: string): SignedAnchor {
  const statement = canonicalJson({
    v: 1,
    type: 'pin.trail-anchor',
    workspace: 'w',
    tenant: 't',
    seq,
    hash,
    anchoredAt: '2030-01-01T00:00:00Z',
    trigger: 'evidence-export',
    keyId: keyIdOf(publicKey),
  });
  return { statement, signature: sign(null, Buffer.from(statement), privateKey).toString('base64') };
}

/** A v2 bundle: the export event names the manifest digest and directly follows the checkpoint. */
function attested(m = manifest(2), named = jsonDigest(m)) {
  const payload = JSON.stringify({
    workspace: 'w',
    runId: 'r1',
    type: 'evidence.exported',
    data: { manifestDigest: named },
  });
  const event = { seq: 5, prevHash: checkpoint.hash, hash: sha256(checkpoint.hash + '\n' + payload), payload };
  const anchor = anchorOf(event.seq, event.hash);
  const bundle = {
    manifest: m,
    manifestDigest: jsonDigest(m),
    contents: [{ id: 's1', rawBase64: content.toString('base64') }],
    attestation: { event, anchor },
  };
  return { bundle, anchors: [anchor] };
}

// @req FR-04 M2-6 FR-36
test('a v2 evidence manifest is authenticated offline by its signed export event', () => {
  const { bundle, anchors } = attested();
  const verdict = verifyEvidenceBundle(bundle, anchors, publicKey);
  assert.equal(verdict.valid, true, verdict.issues.join('; '));
  assert.equal(verdict.manifestAuthenticated, true);
  assert.equal(verdict.format, 2);
});

// @req FR-04 M2-6 FR-36
test('editing a bundle and recomputing its digests is caught: the signed event names the original manifest', () => {
  const { bundle, anchors } = attested();
  const edited = structuredClone(bundle);
  edited.manifest.run.status = 'failed';
  edited.contents[0].rawBase64 = Buffer.from('forged source').toString('base64');
  edited.manifest.contents[0].digest = sha256(Buffer.from('forged source'));
  edited.manifestDigest = jsonDigest(edited.manifest);
  const verdict = verifyEvidenceBundle(edited, anchors, publicKey);
  assert.equal(verdict.valid, false);
  assert.deepEqual(verdict.issues, ['Attestation event does not name this manifest']);
  const detached = attested(manifest(2, { checkpoint: { seq: 4, hash: sha256('another head') } }));
  assert.match(verifyEvidenceBundle(detached.bundle, detached.anchors, publicKey).issues.join(), /does not follow/);
  const stripped = { ...bundle, attestation: undefined };
  assert.match(verifyEvidenceBundle(stripped, anchors, publicKey).issues.join(), /Manifest not authenticated/);
  const stranger = generateKeyPairSync('ed25519').publicKey;
  assert.match(verifyEvidenceBundle(bundle, anchors, stranger).issues.join(), /unknown key/);
});

// @req FR-04 M2-6 FR-36
test('a v1 bundle still verifies its digests but is reported as not authenticated, never as a pass', () => {
  const head = anchorOf(checkpoint.seq, checkpoint.hash);
  const m = manifest(1, { anchor: head });
  // A consistently edited v1 bundle: the old verifier passed it, since nothing signed the manifest.
  m.run.status = 'edited';
  const bundle = {
    manifest: m,
    manifestDigest: jsonDigest(m),
    contents: [{ id: 's1', rawBase64: content.toString('base64') }],
  };
  const verdict = verifyEvidenceBundle(bundle, [head], publicKey);
  assert.equal(verdict.valid, false);
  assert.equal(verdict.manifestAuthenticated, false);
  assert.deepEqual(verdict.issues, ['Manifest not authenticated (format v1)']);
});

// One rule decides every kind and format; the server, the offline verifiers and the OQ check all ask it.
// @req FR-04 M2-6 FR-36 FR-34
test('the format policy for both bundle kinds: v2 authenticates, v1 is checked on its checkpoint, others refused', () => {
  const head = anchorOf(checkpoint.seq, checkpoint.hash);
  const elsewhere = anchorOf(checkpoint.seq, sha256('another head'));
  const v2 = attested().bundle;
  assert.deepEqual(authenticateBundle(v2, 'evidence', publicKey), {
    format: 2,
    authenticated: true,
    anchor: v2.attestation.anchor,
    issues: [],
  });
  // Evidence v1: the checkpoint anchor is checked, but the manifest is never authenticated by it.
  const evidenceV1 = (anchor?: SignedAnchor) => ({ manifest: manifest(1, anchor ? { anchor } : {}) });
  assert.deepEqual(authenticateBundle(evidenceV1(head), 'evidence', publicKey), {
    format: 1,
    authenticated: false,
    unauthenticated: 'Manifest not authenticated (format v1)',
    anchor: head,
    issues: [],
  });
  assert.deepEqual(authenticateBundle(evidenceV1(elsewhere), 'evidence', publicKey).issues, [
    'Bundle: Anchor does not sign the bundle checkpoint',
  ]);
  // IQ/OQ v1 (immutable, recorded before format v2) passes on its checkpoint anchor; without one it fails.
  const iqOqV1 = (extra: Record<string, unknown>) => ({
    manifest: { version: 1, workspace: 'w', checkpoint, ...extra },
  });
  const accepted = authenticateBundle(iqOqV1({ anchor: head }), 'iq-oq', publicKey);
  assert.deepEqual([accepted.issues, accepted.authenticated, accepted.unauthenticated], [[], false, undefined]);
  assert.deepEqual(authenticateBundle(iqOqV1({}), 'iq-oq', publicKey).issues, ['Bundle carries no signed anchor']);
  // A format nobody wrote is refused for IQ/OQ, not checked as if it were v2.
  assert.deepEqual(authenticateBundle({ manifest: { version: 3 } }, 'iq-oq', publicKey).issues, [
    'Unknown IQ/OQ bundle format (3)',
  ]);
});
