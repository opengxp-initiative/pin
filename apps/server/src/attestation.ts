import type { KeyObject } from 'node:crypto';
import type pg from 'pg';
import type { Context } from './context.ts';
import type { RecordData, Scope } from './store.ts';
import { jsonDigest } from './manifest-digest.ts';
import { checkpointAnchorIssue, GENESIS, sha256, type ChainLink, type SignedAnchor } from './trail-chain.ts';

/** Evidence bundle format. v2 (16 November 2026) is the first whose manifest a verifier can authenticate offline. */
export const EVIDENCE_FORMAT = 2;

/**
 * A committed Trail event plus a witness anchor that signs exactly that event's head. It travels beside a manifest,
 * not inside it, because the event names the manifest's digest. With only the anchor public key, a verifier
 * recomputes the event hash, checks the signature, and reads the digest the event carries.
 */
export type Attestation = { event: ChainLink; anchor: SignedAnchor };
export type Attested<T> = { value: T; attestation: Attestation | null; failure?: Error };
type Written = { seq: number; prevHash: string; hash: string; payload: string };

export class Attestations {
  constructor(private c: Context) {}

  /**
   * Commits `work`, then has the event it returns signed (`TrailAnchors.commitAndSign`). When signing fails the
   * commit stands and `failure` says why; a retry attests a new event.
   */
  async commit<T>(scope: Scope, work: (tx: pg.PoolClient) => Promise<{ value: T; event: Written }>) {
    const { value, event, anchor, failure } = await this.c.anchors.commitAndSign(scope, work);
    const attestation = anchor && { event: linkOf(event), anchor };
    return { value, attestation, ...(failure && { failure }) } as Attested<T>;
  }

  /** The earliest stored event of `types` whose `field` equals `value` and whose head has a trusted anchor. */
  async find(scope: Scope, types: string[], field: string, value: string): Promise<Attestation | null> {
    if (!this.c.anchors.enabled) return null;
    const rows = (
      await this.c.store.pool.query(
        `SELECT e.seq,e.prev_hash,e.hash,e.payload_text,a.statement,a.signature FROM events e
           JOIN trail_anchors a ON a.workspace=e.workspace AND a.seq=e.seq AND a.hash=e.hash
          WHERE e.workspace=$1 AND e.type = ANY($2) AND e.data->>$3 = $4 ORDER BY e.seq, a.id`,
        [scope.workspace, types, field, value],
      )
    ).rows;
    for (const row of rows) {
      const anchor = { statement: row.statement, signature: row.signature };
      if (this.c.anchors.open(anchor).problem) continue;
      const event = { seq: Number(row.seq), prevHash: row.prev_hash, hash: row.hash, payload: row.payload_text };
      return { event, anchor };
    }
    return null;
  }
}

/**
 * Offline check of an attestation in `workspace`: the event hashes to its hash and the anchor signs exactly that
 * head. Returns the event's parsed payload ({workspace, runId, actorId, type, data, ...}) only when both hold.
 */
function checkAttestation(attestation: any, key: KeyObject, workspace: string) {
  const link = attestation?.event;
  const anchor = attestation?.anchor;
  if (!link || typeof anchor?.statement !== 'string' || typeof anchor.signature !== 'string')
    return { issues: ['Manifest not authenticated: the bundle carries no attestation'], event: null };
  const issues: string[] = [];
  if (typeof link.payload !== 'string' || sha256(link.prevHash + '\n' + link.payload) !== link.hash)
    issues.push('Attestation event does not match its hash');
  const signs = checkpointAnchorIssue(anchor, key, { workspace, seq: link.seq, hash: link.hash }, 'the event');
  if (signs) issues.push(`Attestation: ${signs}`);
  const event = parsed(link.payload);
  if (event?.workspace !== workspace) issues.push('Attestation event belongs to another workspace');
  return { issues, event: issues.length ? null : event };
}

/** The two kinds of signed bundle: a run's evidence export and a recorded IQ/OQ report. */
export type BundleKind = 'evidence' | 'iq-oq';

/** What a bundle's signatures establish. */
export interface BundleAuthentication {
  format: unknown;
  /** The manifest is bound to a committed, signed Trail event that names it (format v2). */
  authenticated: boolean;
  /**
   * Set when the format cannot authenticate the manifest although its signatures are in order (evidence v1). An
   * offline verifier, which has nothing else to go on, reports it; the server has its retained export event.
   */
  unauthenticated?: string;
  /** The anchor the bundle carries (v2: its attestation's, v1: its checkpoint anchor), for export membership. */
  anchor: SignedAnchor | null;
  /** What is wrong with the bundle's signatures. */
  issues: string[];
}

/**
 * The one rule for a bundle's signatures, for both kinds and every format, on the server and offline.
 *
 * - Format v2 (from 16 November 2026): an attestation travels beside the manifest. Its committed event must name
 *   this manifest and be signed by an anchor of exactly that event. Evidence: `evidence.exported` names the manifest
 *   digest and run and directly follows the bundle checkpoint. IQ/OQ: `iq-oq.recorded` at the bundle checkpoint
 *   names the report, its result and corroboration digests and its author, or a later `iq-oq.attested` names the
 *   report and the manifest digest.
 * - Format v1: the manifest carried an anchor of its checkpoint only, which is checked. Such an evidence manifest is
 *   never authenticated (`unauthenticated`). An IQ/OQ report recorded as v1 is immutable and is accepted on its
 *   checkpoint anchor, as it was when recorded (docs/architecture/trail-anchoring.md, "Older bundles").
 * - Any other IQ/OQ format is refused; evidence of any other format is treated as v1.
 */
export function authenticateBundle(bundle: any, kind: BundleKind, key: KeyObject): BundleAuthentication {
  const m = bundle?.manifest ?? {};
  const format = m.version;
  if (format === 2) {
    const issues = kind === 'evidence' ? evidenceAttestationIssues(bundle, key) : iqOqAttestationIssues(bundle, key);
    return { format, authenticated: issues.length === 0, anchor: bundle.attestation?.anchor ?? null, issues };
  }
  if (kind === 'iq-oq' && format !== 1)
    return { format, authenticated: false, anchor: null, issues: [`Unknown IQ/OQ bundle format (${format})`] };
  const workspace = kind === 'evidence' ? m.run?.workspace : m.workspace;
  const issues: string[] = [];
  if (m.anchor) {
    const signs = checkpointAnchorIssue(m.anchor, key, { workspace, seq: m.checkpoint?.seq, hash: m.checkpoint?.hash });
    if (signs) issues.push(`Bundle: ${signs}`);
  } else if (kind === 'iq-oq') issues.push('Bundle carries no signed anchor');
  return {
    format,
    authenticated: false,
    ...(kind === 'evidence' && { unauthenticated: `Manifest not authenticated (format v${format ?? 'unknown'})` }),
    anchor: m.anchor ?? null,
    issues,
  };
}

/** Evidence v2: `evidence.exported` names this manifest digest and run and directly follows the checkpoint. */
function evidenceAttestationIssues(bundle: any, key: KeyObject) {
  const m = bundle.manifest;
  const { issues, event } = checkAttestation(bundle.attestation, key, m.run?.workspace);
  if (!event) return issues;
  if (
    event.type !== 'evidence.exported' ||
    event.runId !== m.run?.id ||
    event.data?.manifestDigest !== bundle.manifestDigest
  )
    issues.push('Attestation event does not name this manifest');
  if (bundle.attestation.event.prevHash !== (m.checkpoint?.hash ?? GENESIS))
    issues.push('Attestation event does not follow the bundle checkpoint');
  return issues;
}

/** IQ/OQ v2: the recording event binds the checkpoint, corroboration and author; a later attestation the manifest. */
function iqOqAttestationIssues(bundle: any, key: KeyObject) {
  const m = bundle.manifest;
  const { issues, event } = checkAttestation(bundle.attestation, key, m.workspace);
  if (!event) return issues;
  const data = event.data ?? {};
  const names = data.reportId === m.id && data.resultDigest === m.resultDigest;
  const link = bundle.attestation.event;
  const recorded =
    event.type === 'iq-oq.recorded' &&
    link.seq === m.checkpoint?.seq &&
    link.hash === m.checkpoint?.hash &&
    event.actorId === m.recordedBy &&
    data.corroborationDigest === jsonDigest(m.corroboration);
  const attested = event.type === 'iq-oq.attested' && data.manifestDigest === bundle.manifestDigest;
  if (!names || !(recorded || attested)) issues.push('Attestation event does not name this report');
  return issues;
}

const linkOf = ({ seq, prevHash, hash, payload }: Written): ChainLink => ({ seq, prevHash, hash, payload });

function parsed(payload: unknown): RecordData | null {
  try {
    return typeof payload === 'string' ? JSON.parse(payload) : null;
  } catch {
    return null;
  }
}
