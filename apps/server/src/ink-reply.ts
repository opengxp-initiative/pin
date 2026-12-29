import { verifyBundle } from './documents.ts';
import type { FastifyReply } from 'fastify';
import { readFile } from 'node:fs/promises';
import { exportInk, signerFromPem, type PinEvidence } from '@pin/core/ink-export';
import type { Context } from './context.ts';
import { checkManifestDigest, jsonDigest } from './manifest-digest.ts';
import { requireValue, type RecordData } from './store.ts';
import { authenticateBundle } from './attestation.ts';

// Never accept a key, a path, an endpoint or a trust root from the HTTP request.
export async function inkReply(c: Context, reply: FastifyReply, kind: PinEvidence['kind'], bundle: RecordData) {
  const path = c.config.inkSigningKeyFile;
  requireValue(path, 'Ink export is not configured', 503);
  // Ink v0.1 limits a single content entry to 64 MiB. The full legacy JSON is one signed entry.
  requireValue(
    Buffer.byteLength(JSON.stringify(bundle)) <= 64 * 1024 * 1024,
    'Ink snapshot exceeds 64 MiB. Export JSON instead.',
    413,
  );
  if (kind !== 'audit-review') {
    const key = c.anchors.config?.signer.publicKey;
    requireValue(
      key &&
        (kind === 'run'
          ? verifyBundle(bundle).valid
          : checkManifestDigest(bundle.manifest, bundle.manifestDigest).issues.length === 0) &&
        authenticateBundle(bundle, kind === 'run' ? 'evidence' : kind, key).authenticated,
      'Ink export requires a verified Pin attestation',
      409,
    );
    if (kind === 'iq-oq') {
      requireValue(jsonDigest(bundle.manifest.report) === bundle.manifest.resultDigest, 'Report digest mismatch', 409);
      requireValue(
        bundle.manifest.report.checks.some((check: RecordData) => check.status !== 'info'),
        'No qualification checks were recorded',
        409,
      );
    }
  }
  let signer;
  try {
    signer = signerFromPem(await readFile(path!, 'utf8'));
  } catch {
    return reply.code(503).send({ error: 'Ink signing key unavailable' });
  }
  // These are the internal bundles assembled by the authorized Pin routes. Their complete legacy JSON
  // is retained, and the Ink emitter validates every predicate against the pinned schemas before signing.
  const sealed = await exportInk({ kind, bundle } as PinEvidence, signer);
  return reply
    .type('application/vnd.opengxp.ink')
    .header('Content-Disposition', 'attachment; filename="pin-' + kind + '.ink"')
    .send(Buffer.from(sealed.bytes));
}
