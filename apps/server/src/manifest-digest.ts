import { canonicalJson } from '@pin/core';
import { sha256 } from './trail-chain.ts';

/**
 * How a bundle's `manifestDigest` is computed: SHA-256 over the RFC 8785 canonical JSON of the manifest, which
 * declares the scheme as `digestScheme`. A faithful copy (re-serialised, re-ordered, pretty-printed) therefore
 * verifies with only the public key, and a future scheme can be told apart from this one.
 */
export const JCS_SHA256 = 'jcs-sha256';

export type DigestCheck = { scheme: typeof JCS_SHA256 | null; issues: string[] };

/**
 * The one digest of a JSON value (FR-34): SHA-256 (hex) over its RFC 8785 canonical form. jsonb, clients and
 * JSON.stringify do not keep member order, so every recorded digest of JSON (manifests, configurations, criteria,
 * summaries, results) is taken with this.
 */
export const jsonDigest = (value: unknown) => sha256(canonicalJson(value));

/** Whether `expected` is the digest of `manifest` under the scheme the manifest declares. */
export function checkManifestDigest(manifest: unknown, expected: unknown): DigestCheck {
  if (typeof expected !== 'string') return { scheme: null, issues: ['Manifest digest missing'] };
  if ((manifest as { digestScheme?: unknown } | null)?.digestScheme !== JCS_SHA256)
    return { scheme: null, issues: ['Unknown manifest digest scheme'] };
  if (jsonDigest(manifest) !== expected) return { scheme: null, issues: ['Manifest integrity mismatch'] };
  return { scheme: JCS_SHA256, issues: [] };
}
