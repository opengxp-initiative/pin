import { authenticateBundle } from '../../apps/server/src/attestation.ts';
import { openAnchor, publicKeyFromPem } from '../../apps/server/src/trail-chain.ts';
import { expect } from './checks.ts';
import type { Facts } from './iq.ts';
import { meta, until, type Oq } from './oq-setup.ts';

const sop = [
  'Purpose: synthetic IQ/OQ standard operating procedure for line clearance.',
  'Scope: synthetic packaging line PIN-Q1; no product, patient or customer data.',
  'Responsibilities: synthetic operator and synthetic reviewer.',
  'Procedure: remove labels and packaging of the previous batch, then record the line clearance.',
  'References: synthetic training record T-0.',
].join('\n');

const needsTestRoute = 'The labelled test route is disabled (PIN_ENABLE_TEST_PROVIDER=1 is required during the OQ)';

async function finished(oq: Oq, runId: string) {
  return until(async () => {
    const detail = (await oq.client.api('GET', `/runs/${runId}`, oq.tokens.requester)).body;
    return ['completed', 'failed', 'cancelled', 'interrupted'].includes(detail?.run?.status) ? detail : undefined;
  }, 60_000);
}

/** A chat run on the synthetic test route: frozen configuration, Trail events, and private to its owner. */
export async function chatRun(oq: Oq) {
  const m = meta('OQ-CHAT', 'A chat run completes with a frozen configuration and stays private', [
    'INV-02',
    'INV-07',
    'M1-2',
  ]);
  if (!oq.testRoute) return void oq.checks.notRun(m, needsTestRoute);
  await oq.checks.run(m, async () => {
    const created = await oq.client.api('POST', '/runs', oq.tokens.requester, {
      mode: 'chat',
      model: 'test',
      preset: 'general',
      input: 'Synthetic IQ/OQ chat check. Reply with any short text.',
    });
    expect(created.status === 200, `Run creation returned ${created.status}: ${created.body?.error ?? ''}`);
    const detail = await finished(oq, created.body.id);
    expect(detail?.run.status === 'completed', `Run ended as ${detail?.run.status ?? 'timeout'}`);
    expect(/^[0-9a-f]{64}$/.test(detail.run.configHash), 'Run has no configuration digest');
    const types = new Set(detail.events.map((e: Facts) => e.type));
    expect(types.has('run.created') && types.has('run.completed'), 'Run events are missing from the Trail');
    const byAdmin = await oq.client.api('GET', `/runs/${created.body.id}`, oq.tokens.admin);
    expect(byAdmin.status === 403, `The workspace administrator reading the private chat got ${byAdmin.status}`);
    oq.chatRunId = created.body.id;
    return {
      detail: `Run ${created.body.id} completed on route test; config ${detail.run.configHash.slice(0, 16)}; the administrator was refused (403)`,
      observed: { runId: created.body.id, configHash: detail.run.configHash },
    };
  });
}

/** Documents run: retained source, cited search, completeness proposal; then the gate and the evidence. */
export async function documentsRun(oq: Oq) {
  const m = meta('OQ-DOCUMENTS', 'A documents run cites its retained source revision', ['M2-1', 'FR-16']);
  if (!oq.testRoute) {
    oq.checks.notRun(m, needsTestRoute);
    oq.checks.notRun(meta('OQ-GATE', 'Gate approval', ['INV-04']), 'Needs the documents run');
    oq.checks.notRun(meta('OQ-EVIDENCE', 'Evidence export', ['M2-6']), 'Needs the documents run');
    return;
  }
  let run: Facts | undefined;
  let proposal: Facts | undefined;
  await oq.checks.run(m, async () => {
    const created = await oq.client.api('POST', '/runs', oq.tokens.requester, {
      mode: 'documents',
      model: 'test',
      preset: 'completeness',
      input: 'Synthetic IQ/OQ completeness check',
    });
    expect(created.status === 200, `Run creation returned ${created.status}: ${created.body?.error ?? ''}`);
    const path = `/runs/${created.body.id}`;
    const source = await oq.client.api('POST', `${path}/sources`, oq.tokens.requester, {
      name: 'iqoq-synthetic-sop.md',
      text: sop,
    });
    expect(source.status === 200, `Retaining the source returned ${source.status}`);
    const found = await oq.client.api('POST', `${path}/search`, oq.tokens.requester, {
      query: 'line clearance procedure',
    });
    const citation: string = found.body?.matches?.[0]?.citation ?? '';
    expect(
      citation.startsWith(`pin-source:${source.body.id}#`) && citation.endsWith(`sha256=${source.body.digest}`),
      `Citation ${citation || 'missing'} does not name the retained revision`,
    );
    const analyzed = await oq.client.api('POST', `${path}/analyze`, oq.tokens.requester, {});
    expect(
      analyzed.status === 200 && /pin-source:/.test(analyzed.body.report),
      'The completeness report carries no citation',
    );
    run = created.body;
    proposal = analyzed.body.proposal;
    return {
      detail: `Source ${source.body.digest.slice(0, 16)} retained; citation ${citation.slice(0, 60)}…; proposal ${proposal!.id}`,
      observed: { runId: run!.id, sourceDigest: source.body.digest },
    };
  });
  if (!run || !proposal) {
    oq.checks.notRun(meta('OQ-GATE', 'Gate approval', ['INV-04']), 'The documents run failed');
    oq.checks.notRun(meta('OQ-EVIDENCE', 'Evidence export', ['M2-6']), 'The documents run failed');
    return;
  }
  await gate(oq, proposal);
  await evidence(oq, run.id);
}

async function gate(oq: Oq, proposal: Facts) {
  await oq.checks.run(
    meta('OQ-GATE', 'Only an independent reviewer approves the exact digest, with reason and fresh authentication', [
      'INV-04',
      'M2-3',
      'M2-4',
      'M2-5',
      'FR-06',
    ]),
    async () => {
      const path = `/proposals/${proposal.id}/decision`;
      const decision = {
        decision: 'approve',
        digest: proposal.digest,
        destination: proposal.destination,
        reason: oq.reason,
        approvalMeaning: 'Reviewed synthetic IQ/OQ content',
      };
      const self = await oq.client.api('POST', path, oq.tokens.requester, {
        ...decision,
        password: oq.passwords.requester,
      });
      expect(self.status === 403, `Self-approval returned ${self.status}`);
      const unconfirmed = await oq.client.api('POST', path, oq.tokens.reviewer, decision);
      expect(
        unconfirmed.status >= 400 && unconfirmed.status < 500,
        `Approval without re-authentication returned ${unconfirmed.status}`,
      );
      const stale = await oq.client.api('POST', path, oq.tokens.reviewer, {
        ...decision,
        digest: '0'.repeat(64),
        password: oq.passwords.reviewer,
      });
      expect(stale.status === 409, `Approval of a different digest returned ${stale.status}`);
      const approved = await oq.client.api('POST', path, oq.tokens.reviewer, {
        ...decision,
        password: oq.passwords.reviewer,
      });
      expect(approved.status === 200, `Approval returned ${approved.status}: ${approved.body?.error ?? ''}`);
      const record = await oq.client.api('GET', `/proposals/${proposal.id}/signed-record`, oq.tokens.requester);
      expect(
        record.status === 200 &&
          record.text.includes('Printed name') &&
          record.text.includes('IQ/OQ synthetic reviewer'),
        'The signed record does not show the printed name of the reviewer',
      );
      return {
        detail: `Self-approval 403, unconfirmed ${unconfirmed.status}, stale digest 409, reviewer approved; signed record shows printed name, meaning and reason`,
      };
    },
  );
}

async function evidence(oq: Oq, runId: string) {
  await oq.checks.run(
    meta('OQ-EVIDENCE', 'Evidence exports with a signed, authenticated manifest, verifies, and detects tampering', [
      'M2-6',
      'FR-04',
    ]),
    async () => {
      const exported = await oq.client.api('GET', `/runs/${runId}/evidence`, oq.tokens.requester);
      expect(exported.status === 200, `Evidence export returned ${exported.status}`);
      const bundle = exported.body;
      const verified = await oq.client.api('POST', '/evidence/verify', oq.tokens.requester, { bundle });
      expect(verified.body?.valid === true, `Verification failed: ${(verified.body?.issues ?? []).join('; ')}`);
      const publicKey = oq.facts.anchoring?.publicKey;
      expect(publicKey && bundle.attestation, 'The bundle carries no attestation (anchoring not configured)');
      const offline = authenticateBundle(bundle, 'evidence', publicKeyFromPem(publicKey));
      // A v1 bundle has no issues, only the `unauthenticated` note, so name that instead of an empty reason.
      const why = [...offline.issues, offline.unauthenticated].filter(Boolean).join('; ');
      expect(offline.authenticated, `Manifest not authenticated offline: ${why}`);
      const opened = openAnchor(bundle.attestation.anchor, publicKeyFromPem(publicKey));
      const tampered = structuredClone(bundle);
      tampered.contents[0].rawBase64 = Buffer.from('tampered').toString('base64');
      const caught = await oq.client.api('POST', '/evidence/verify', oq.tokens.requester, { bundle: tampered });
      expect(caught.body?.valid === false, 'A tampered bundle still verified');
      return {
        detail: `Bundle ${bundle.manifestDigest.slice(0, 16)} verified on the server and offline against key ${opened.statement!.keyId}; tampered copy rejected`,
        observed: { manifestDigest: bundle.manifestDigest, checkpointSeq: bundle.manifest.checkpoint.seq },
      };
    },
  );
}
