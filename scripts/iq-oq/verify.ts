import type { KeyObject } from 'node:crypto';
import { authenticateBundle } from '../../apps/server/src/attestation.ts';
import { checkManifestDigest, jsonDigest } from '../../apps/server/src/manifest-digest.ts';
import type { SignedAnchor } from '../../apps/server/src/trail-chain.ts';

/**
 * Offline check of a recorded IQ/OQ bundle. Trusts only the anchor public key (and, when given, the anchor export
 * file): both digests are recomputed over RFC 8785 canonical JSON. Format v2 carries an attestation: a committed
 * Trail event naming this report's digests and an anchor signing exactly that event. Format v1 carried an anchor of
 * the iq-oq.recorded checkpoint inside the manifest. Witness-signed anchors verify the same way; the witness's head
 * log (`heads-<keyId>.jsonl`) can be passed as the export, since its lines are anchor-export lines.
 */
export function verifyIqOqBundle(bundle: any, publicKey: KeyObject, exported?: SignedAnchor[]) {
  const issues: string[] = [];
  const m = bundle?.manifest ?? {};
  if (m.kind !== 'pin.iq-oq') issues.push('Not an IQ/OQ bundle');
  const digest = checkManifestDigest(m, bundle?.manifestDigest);
  if (digest.issues.length) issues.push('Manifest digest does not match the manifest');
  if (jsonDigest(m.report) !== m.resultDigest) issues.push('Result digest does not match the report');
  const signed = authenticateBundle(bundle, 'iq-oq', publicKey);
  issues.push(...signed.issues);
  const anchor = signed.anchor;
  if (anchor && exported && !exported.some(a => a.signature === anchor.signature))
    issues.push('Anchor is not in the anchor export');
  return {
    valid: issues.length === 0,
    issues,
    reportId: m.id,
    verdict: m.verdict,
    resultDigest: m.resultDigest,
    digestScheme: digest.scheme,
    format: m.version,
  };
}
