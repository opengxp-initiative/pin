import { access, constants } from 'node:fs/promises';
import { engineIdentity } from '@pin/runtime-pi';
import { anchorKeyExposure } from './anchor-exposure.ts';
import type { Context } from './context.ts';
import { directlyReachable } from './egress-gateway.ts';
import { extractWorkerFacts } from './extract-worker.ts';
import { Migrations } from './migrations.ts';
import { listApproved } from './registry-model.ts';
import type { Actor } from './store.ts';

export const serverVersion = '0.1.0';

/** A host allow-list as the TSA and KMS loaders enforce it: comma-separated, trimmed, case-insensitive. */
const hostList = (value?: string) =>
  (value ?? '')
    .split(',')
    .map(v => v.trim().toLowerCase())
    .filter(Boolean);

/** True when the named file is readable by this process. The file itself is never opened here. */
const readable = (path?: string) =>
  path
    ? access(path, constants.R_OK).then(
        () => true,
        () => false,
      )
    : Promise.resolve(false);

/**
 * Installation facts for IQ, read by an administrator. Secrets are reported as present or absent only, and key ids
 * are public fingerprints. Everything here describes this server process, so the IQ runner compares it against the
 * operator's expectations rather than trusting a label.
 */
export async function installationFacts(c: Context, actor: Actor) {
  return {
    server: {
      version: serverVersion,
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
      runtimeEngine: engineIdentity[c.config.runtimeEngine],
      buildCommit: c.config.build.commit,
      imageDigest: c.config.build.imageDigest,
      recordValidation: c.store.validation,
      testRouteEnabled: c.config.testProvider,
    },
    migrations: await migrationFacts(c),
    database: await databaseFacts(c),
    secrets: await secretFacts(c, actor),
    anchoring: await anchorFacts(c),
    egress: await egressFacts(c, actor),
    gateway: await gatewayFacts(c, actor),
    extraction: await extractWorkerFacts(c.config.extraction),
    transport: {
      hsts: c.config.hsts,
      trustProxy: c.config.trustProxy === '1',
      publicUrl: c.config.publicUrl ?? null,
      listenHost: c.config.host,
    },
  };
}

async function migrationFacts(c: Context) {
  const migrations = new Migrations(c.store.pool);
  const expected = (await migrations.files()).map(({ version, name, checksum }) => ({ version, name, checksum }));
  const applied = (
    await c.store.pool.query('SELECT version,name,checksum,applied_at FROM schema_version ORDER BY version')
  ).rows.map(r => ({ version: r.version, name: r.name, checksum: r.checksum, appliedAt: r.applied_at }));
  const problem = await migrations.verify().then(
    () => null,
    (e: Error) => e.message,
  );
  return { expected, applied, verified: problem === null, problem };
}

/** The runtime role must be neither superuser nor the owner of the Trail table (plan §7, invariant 7). */
async function databaseFacts(c: Context) {
  const row = (
    await c.store.pool.query(
      `SELECT current_setting('server_version') AS version, current_user AS role,
              (SELECT rolsuper FROM pg_roles WHERE rolname=current_user) AS superuser,
              (SELECT tableowner FROM pg_tables WHERE schemaname='public' AND tablename='events') AS trail_owner`,
    )
  ).rows[0];
  return {
    serverVersion: row.version,
    runtimeRole: row.role,
    runtimeIsSuperuser: row.superuser === true,
    runtimeOwnsTrail: row.trail_owner === row.role,
  };
}

async function secretFacts(c: Context, actor: Actor) {
  const routes = await listApproved(c.store, actor);
  const credentials = await Promise.all(
    [...new Set(routes.map(r => r.credentialRef).filter((r): r is string => Boolean(r)))].map(async ref => ({
      name: `model credential "${ref}"`,
      present: await readable(c.config.credentials.file(ref)),
      // Behind the egress gateway the key belongs in the gateway container, not here (IQ-GATEWAY checks that).
      heldBy: c.egress ? 'egress gateway' : 'app',
    })),
  );
  return [
    { name: 'content KEK', present: Boolean(c.store.content), fingerprint: c.store.content?.kekId ?? null },
    // With the witness the key is not here: present means a signer answers with this public key fingerprint.
    {
      name: 'Trail anchor signing key',
      present: c.anchors.enabled,
      fingerprint: c.anchors.config?.signer.keyId ?? null,
    },
    { name: 'bootstrap password', present: Boolean(c.config.bootstrapPassword), fingerprint: null },
    ...credentials.map(entry => ({ ...entry, fingerprint: null })),
  ];
}

/**
 * Egress gateway facts (FR-37): which issuer key the app signs with, which keys the gateway trusts, that the app
 * holds no provider credential, and that it cannot open a connection to any model host itself.
 */
async function gatewayFacts(c: Context, actor: Actor) {
  const ticketKey = { ticketKeyId: c.tickets.keyId, ticketKeySource: c.tickets.source };
  if (!c.egress) return { configured: false, ...ticketKey };
  const routes = (await listApproved(c.store, actor)).filter(r => r.location !== 'test');
  const refs = [...new Set(routes.map(r => r.credentialRef).filter((r): r is string => Boolean(r)))];
  const held = await Promise.all(
    refs.map(async ref => ((await readable(c.config.credentials.file(ref))) ? ref : null)),
  );
  const directReach = await Promise.all(
    routes.map(async r => ({
      route: r.route,
      host: hostOf(r.endpoint),
      reachable: await directlyReachable(r.endpoint),
    })),
  );
  return {
    configured: true,
    url: c.egress.url.origin,
    ...ticketKey,
    gatewayTrusts: await c.egress.trustedKeys(),
    appCredentials: held.filter(Boolean),
    directReach,
  };
}

/** Which signer holds the anchor key, and whether this process can read that key (it must not, IQ-WITNESS). */
async function anchorFacts(c: Context) {
  const signer = c.anchors.config?.signer;
  const exposure = signer ? await anchorKeyExposure(signer, c.config.env) : null;
  return {
    configured: c.anchors.enabled,
    signer: signer?.mode ?? null,
    witness: signer?.location ?? null,
    keyId: signer?.keyId ?? null,
    publicKey: signer?.publicPem ?? null,
    keyReadableByApp: exposure?.exposed ?? null,
    keyReadableAt: exposure?.where ?? [],
    intervalMs: c.anchors.config?.intervalMs ?? null,
    tsaUrl: signer?.tsaUrl ?? null,
  };
}

async function egressFacts(c: Context, actor: Actor) {
  const routes = await listApproved(c.store, actor);
  return {
    modelRoutes: routes.map(r => ({
      route: r.route,
      location: r.location,
      host: hostOf(r.endpoint),
      https: r.endpoint.startsWith('https://'),
    })),
    smtpAllowedHosts: c.config.smtpAllowedHosts,
    tsaAllowedHosts: hostList(c.config.env.PIN_TSA_ALLOWED_HOSTS),
    kmsAllowedHosts: hostList(c.config.env.PIN_CONTENT_KMS_ALLOWED_HOSTS),
    extractionUrl: c.config.extraction.url ? hostOf(c.config.extraction.url) : null,
    anchorWitness: c.anchors.config?.signer.location ?? null,
    webhookDestinations: ['fixture'],
    corsOrigins: c.config.corsOrigins ?? [],
  };
}

function hostOf(url?: string) {
  try {
    return url ? new URL(url).host : null;
  } catch {
    return null;
  }
}
