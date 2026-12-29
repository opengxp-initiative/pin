import { canonicalJson, digestOf, hexOf, sha256Hex, type Digest } from '@opengxp/kit';
import {
  createAnchor,
  createRecord,
  Emitter,
  publicKeyPem,
  sealBundle,
  type Content,
  type InkRecord,
  type Predicate,
  type Signer,
  type TimestampAuthority,
} from '@opengxp/ink-format';

type Check = { id: string; requirements: string[]; status: 'pass' | 'fail' | 'not-run' | 'info' };
type Review = {
  from: string;
  to: string;
  conclusion: Predicate<'periodic-review'>['conclusion'];
  nextDue: string;
  findings: { severity: 'observation' | 'deviation'; grade?: 'major' | 'minor' | 'critical'; text: string }[];
};
type TrailEvent = {
  type: string;
  actorId: string;
  payload: string;
  data: { proposalId?: string; digest?: string; destination?: string };
};
type Run = {
  actorId: string;
  id: string;
  model: string;
  config: { version: string | number };
  modelConfig?: { route: string; modelId: string; provenanceKind: string };
  configManifest?: { engine: string };
  configHash?: string;
};
export type PinEvidence =
  | { kind: 'run'; bundle: { manifest: { run: Run; events: TrailEvent[]; sources: unknown[] } } }
  | {
      kind: 'iq-oq';
      bundle: { manifest: { report: { runner: { version: string }; checks: Check[] }; verdict: string } };
    }
  | { kind: 'audit-review'; bundle: { record: Review; proof: unknown } };
type Clock = { stamp: TimestampAuthority; trustedRoot: Uint8Array };
const system = 'opengxp-pin';
const producer = { name: 'pin', version: '0.1.0' };

class Contents {
  readonly entries = new Map<Digest, Content>();
  add(value: unknown, mediaType = 'application/json') {
    // Match the exact JSON view of a Pin response, including omission of absent properties.
    const bytes = Buffer.from(canonicalJson(JSON.parse(JSON.stringify(value))));
    const digest = digestOf(bytes);
    if (!this.entries.has(digest)) this.entries.set(digest, { bytes, mediaType });
    return digest;
  }
}

// A producer signature attests to the export. A Pin login or decision is never a WebAuthn assertion.
export async function exportInk(input: PinEvidence, signer: Signer, clock?: Clock) {
  const contents = new Contents();
  const digest = contents.add(input.bundle, 'application/vnd.opengxp.pin.' + input.kind + '+json');
  const subject = [{ name: 'pin-' + input.kind, digest: { sha256: hexOf(digest) } }];
  const issuedAt = new Date().toISOString();
  const issuer = { id: signer.keyId, kind: 'controller' as const, keyId: signer.keyId };
  const header = (name: string) => ({ system, recordId: 'ink:pin/' + name + '/' + hexOf(digest), issuedAt, issuer });
  const predicate =
    input.kind === 'run' ? 'agent-run' : input.kind === 'iq-oq' ? 'factory-qualification' : 'periodic-review';
  const id = 'pin-' + input.kind;
  const policy = createRecord(
    {
      predicate: 'policy',
      subject,
      body: {
        header: header('policy'),
        id,
        version: '1',
        meanings: ['recorded evidence'],
        signatureClasses: [],
        rules: [{ id: 'one-export', rule: 'count', params: { kind: predicate, min: 1, max: 1 } }],
      },
    },
    signer,
  );
  const policyRef = { id, version: '1', digest: policy.digest };
  const emitter = new Emitter({ system, issuer, trail: { name: id + '-' + hexOf(digest) }, policy: policyRef, signer });
  const options = { subject, issuedAt };
  const records: InkRecord[] = [];
  if (input.kind === 'run') {
    const { run, events, sources } = input.bundle.manifest;
    const created = events.find(event => event.type === 'run.created');
    const provenance = created && JSON.parse(created.payload).provenance;
    const human = provenance?.credentialKind === 'session' || provenance?.credentialKind === 'device';
    const model = run.modelConfig;
    const config = contents.add(run.configManifest ?? run.config);
    if (run.configHash && run.configHash !== hexOf(config)) throw new Error('Frozen configuration digest mismatch');
    records.push(
      emitter.emit(
        'agent-run',
        {
          runtime: run.configManifest?.engine ? { name: 'pin', version: run.configManifest.engine } : producer,
          config: { id: String(run.config.version), digest: config },
          model: {
            route: model?.route ?? run.model,
            id: model?.modelId ?? run.model,
            provenanceKind: model?.provenanceKind ?? 'pin-run-snapshot',
          },
          inputs: sources.map(source => contents.add(source)),
          outputs: [digest],
          attribution: [],
          requestedBy: human
            ? { kind: 'person', id: run.actorId }
            : { kind: 'service', id: provenance?.clientId ?? run.actorId },
          trailRef: run.id,
        },
        options,
      ),
    );
    // Execution replaces the draft's mutable status. Bind the original decision and its exact digest/destination.
    for (const event of events) {
      if (event.type !== 'gate.approved' && event.type !== 'gate.rejected') continue;
      const { proposalId, digest, destination } = event.data;
      if (!proposalId || !digest || !destination) throw new Error('Incomplete gate decision');

      records.push(
        emitter.emit(
          'review',
          {
            reviewer: { kind: 'person', id: event.actorId },
            scope: [contents.add({ proposalId, digest, destination }), contents.add(event)],
            outcome: event.type === 'gate.approved' ? 'approved' : 'rejected',
            findings: [],
          },
          options,
        ),
      );
    }
  } else if (input.kind === 'iq-oq') {
    const { report, verdict } = input.bundle.manifest;
    const checks = report.checks.filter(c => c.status !== 'info');
    if (!checks.length) throw new Error('No qualification checks were recorded');
    records.push(
      emitter.emit(
        'factory-qualification',
        {
          target: { kind: 'ai-harness', id: system, version: producer.version },
          checks: checks.map<Predicate<'factory-qualification'>['checks'][number]>(c => ({
            id: c.id,
            requirementIds: c.requirements,
            result: c.status === 'info' ? 'unavailable' : c.status,
            evidence: [digest],
          })),
          verdict: verdict === 'pass' && checks.every(c => c.status === 'pass') ? 'pass' : 'fail',
          runner: { version: report.runner.version },
        },
        options,
      ),
    );
  } else {
    const { record } = input.bundle;
    records.push(
      emitter.emit(
        'periodic-review',
        {
          system,
          period: { from: record.from, to: record.to },
          inputs: [digest],
          conclusion: record.conclusion,
          nextDue: record.nextDue,
          findings: record.findings.map<Predicate<'periodic-review'>['findings'][number]>((f, i) => ({
            id: 'finding-' + (i + 1),
            severity: f.severity === 'deviation' ? f.grade! : 'info',
            text: contents.add(f.text),
          })),
          approvals: [],
        },
        options,
      ),
    );
  }
  const anchor = await createAnchor({
    trail: { name: emitter.head.name, seq: emitter.head.seq, head: emitter.head.digest },
    signer,
    anchoredAt: issuedAt,
    index: 1,
    tsa: clock?.stamp,
  });
  function authorize(
    name: string,
    target: Predicate<'authorization'>['subject'],
    sha256: string,
    grants: Predicate<'authorization'>['grants']['predicates'],
  ) {
    return createRecord(
      {
        predicate: 'authorization',
        subject: [{ name, digest: { sha256 } }],
        body: {
          header: header(name),
          subject: target,
          holder: { id: signer.keyId, kind: 'controller' },
          grants: { system, predicates: grants },
          validFrom: issuedAt.slice(0, 19) + 'Z',
        },
      },
      signer,
    );
  }
  const authorizations = [
    authorize(
      'issuer',
      { kind: 'key', keyId: signer.keyId, algorithm: 'ed25519', publicKey: signer.publicKeySpki },
      sha256Hex(Buffer.from(signer.publicKeySpki, 'base64')),
      ['bundle', 'policy', 'anchor', ...new Set(records.map(r => r.predicate))],
    ),
  ];
  if (clock)
    authorizations.push(
      authorize('tsa', { kind: 'trusted-root', digest: digestOf(clock.trustedRoot) }, sha256Hex(clock.trustedRoot), []),
    );
  return sealBundle({
    system,
    subject,
    producer,
    header: header('bundle'),
    signer,
    records,
    policies: [policy],
    policy: policyRef,
    bindingClasses: [],
    authorizations,
    anchors: [anchor],
    rootPublicKeyPem: publicKeyPem(signer.publicKey),
    trustedRoot: clock?.trustedRoot,
    contents: [...contents.entries.values()],
  });
}
