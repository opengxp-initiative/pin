import { exportInk, signerFromPem } from '@pin/core/ink-export';
import { rfc3161 } from '@opengxp/ink-format/rfc3161';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { parseAnchorFile, publicKeyFromPem } from '../apps/server/src/trail-chain.ts';
import { Checks } from './iq-oq/checks.ts';
import { PinClient, readPassword } from './iq-oq/client.ts';
import { runIq, type Facts } from './iq-oq/iq.ts';
import { authority, budget, screening, trail, webhook } from './iq-oq/oq-controls.ts';
import { chatRun, documentsRun } from './iq-oq/oq-runs.ts';
import { close, configure, provision } from './iq-oq/oq-setup.ts';
import { verifyIqOqBundle } from './iq-oq/verify.ts';
import { jsonDigest } from '../apps/server/src/manifest-digest.ts';

/**
 * Customer-run IQ/OQ against an installed Pin (docs/qualification/iq-oq.md). Synthetic data only, the labelled
 * test route only, never a paid route; the OQ works in its own dated workspace and closes it afterwards.
 *
 *   node dist/scripts/qualify-installation.js --url https://pin.example.com --user admin \
 *     [--password-file FILE] [--out DIR] [--iq-only] [--anchor-public-key FILE] [--backup-timer UNIT]
 *   node dist/scripts/qualify-installation.js --verify BUNDLE.json --public-key FILE [--anchors anchors.jsonl]
 *
 * The password is typed at the prompt or read from a file; it is never accepted on the command line.
 * Exit 0: recorded and passed. 1: recorded with failures or not-run checks, or verification failed. 2: usage.
 */
export const runnerVersion = 'pin-qualify/0.1.0';

export interface QualifyOptions {
  origin: string;
  username: string;
  password: string;
  out: string;
  iqOnly?: boolean;
  anchorPublicKeyPem?: string;
  backupTimerUnit?: string;
  ink?: { keyFile: string; clock?: ReturnType<typeof rfc3161> };
}

export async function qualify(o: QualifyOptions) {
  if (o.ink && !o.anchorPublicKeyPem) throw new Error('Ink requires an independently supplied --anchor-public-key');
  const signer = o.ink && signerFromPem(await readFile(o.ink.keyFile, 'utf8'));
  const client = new PinClient(o.origin.replace(/\/+$/, ''));
  const checks = new Checks();
  const startedAt = new Date().toISOString();
  const token = await client.login(o.username, o.password);
  const facts = await runIq(client, token, checks, o);
  const workspace = o.iqOnly || !facts ? null : await operational(client, token, o.password, checks, facts);
  const report = {
    runner: { version: runnerVersion, startedAt, finishedAt: new Date().toISOString(), baseUrl: client.origin },
    qualificationWorkspace: workspace,
    checks: checks.list,
  };
  const reason = `IQ/OQ recorded by ${runnerVersion}${workspace ? ` (workspace ${workspace})` : ' (IQ only)'}`;
  const recorded = await client.api('POST', '/admin/iq-oq/reports', token, { report, reason, password: o.password });
  await mkdir(o.out, { recursive: true });
  if (recorded.status !== 200) {
    await writeFile(join(o.out, `pin-iq-oq-unrecorded-${stamp(startedAt)}.json`), JSON.stringify(report, null, 2));
    throw new Error(`Recording the report failed (${recorded.status}): ${recorded.body?.error ?? ''}`);
  }
  const bundle = recorded.body;
  const files = await writeOutputs(client, token, o.out, bundle);
  const key = o.anchorPublicKeyPem || facts?.anchoring?.publicKey;
  const verification = key
    ? verifyIqOqBundle(bundle, publicKeyFromPem(key))
    : { valid: false, issues: ['No anchor public key: anchoring is not configured'] };
  if (bundle.manifest.resultDigest !== jsonDigest(report))
    verification.issues.push('The server recorded a different result digest from the report sent');
  verification.valid = verification.issues.length === 0;
  await writeFile(files.verification, JSON.stringify(verification, null, 2) + '\n');
  if (signer) {
    if (!verification.valid || bundle.manifest.version !== 2)
      throw new Error('Refusing to seal unverified IQ/OQ evidence');
    const ink = await exportInk({ kind: 'iq-oq', bundle }, signer, o.ink?.clock);
    const path = files.json.slice(0, -5) + '.ink';
    await writeFile(path, ink.bytes, { mode: 0o600, flag: 'wx' });
    return { bundle, files: { ...files, ink: path }, verification, facts };
  }
  return { bundle, files, verification, facts };
}

async function operational(client: PinClient, token: string, password: string, checks: Checks, facts: Facts) {
  const oq = await provision(client, token, password, checks, facts);
  if (!oq) return null;
  try {
    await configure(oq);
    await chatRun(oq);
    await authority(oq, token);
    await documentsRun(oq);
    await trail(oq);
    await screening(oq);
    await budget(oq);
    await webhook(oq);
  } finally {
    await close(oq, token, password);
  }
  return oq.workspace;
}

const stamp = (iso: string) => iso.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

async function writeOutputs(client: PinClient, token: string, out: string, bundle: any) {
  const m = bundle.manifest;
  const base = join(out, `pin-iq-oq-${stamp(m.recordedAt)}-${m.id.slice(0, 8)}`);
  const files = {
    json: `${base}.json`,
    html: `${base}.html`,
    pdf: `${base}.pdf`,
    verification: `${base}.verification.json`,
  };
  await writeFile(files.json, JSON.stringify(bundle, null, 2) + '\n');
  await writeFile(files.html, (await client.api('GET', `/admin/iq-oq/reports/${m.id}?format=html`, token)).text);
  await writeFile(files.pdf, await client.bytes(`/admin/iq-oq/reports/${m.id}?format=pdf`, token));
  return files;
}

async function verifyOffline(bundleFile: string, keyFile: string, anchorsFile?: string) {
  const bundle = JSON.parse(await readFile(bundleFile, 'utf8'));
  const key = publicKeyFromPem(await readFile(keyFile, 'utf8'));
  const exported = anchorsFile ? parseAnchorFile(await readFile(anchorsFile, 'utf8')).anchors : undefined;
  return verifyIqOqBundle(bundle, key, exported);
}

async function main() {
  const { values } = parseArgs({
    options: {
      url: { type: 'string' },
      user: { type: 'string' },
      'password-file': { type: 'string' },
      out: { type: 'string', default: 'pin-qualification' },
      'ink-key': { type: 'string' },
      'ink-tsa': { type: 'string' },
      'ink-tsa-ca': { type: 'string' },
      'ink-tsa-digest': { type: 'string' },
      'iq-only': { type: 'boolean' },
      'anchor-public-key': { type: 'string' },
      'backup-timer': { type: 'string' },
      verify: { type: 'string' },
      'public-key': { type: 'string' },
      anchors: { type: 'string' },
    },
  });
  if (values.verify) {
    if (!values['public-key']) return usage();
    const verdict = await verifyOffline(values.verify, values['public-key'], values.anchors);
    process.stdout.write(JSON.stringify(verdict, null, 2) + '\n');
    process.exit(verdict.valid ? 0 : 1);
  }
  if (!values.url || !values.user) return usage();
  const endpoint = values['ink-tsa'],
    ca = values['ink-tsa-ca'],
    expectedRoot = values['ink-tsa-digest'];
  if ((endpoint || ca || expectedRoot) && !(endpoint && ca && expectedRoot && values['ink-key']))
    throw new Error('Timestamping requires --ink-key, --ink-tsa, --ink-tsa-ca and --ink-tsa-digest');
  const clock =
    endpoint && ca && expectedRoot
      ? rfc3161({ endpoint, rootPem: await readFile(ca, 'utf8'), expectedRoot })
      : undefined;
  const result = await qualify({
    ink: values['ink-key'] ? { keyFile: values['ink-key'], clock } : undefined,
    origin: values.url,
    username: values.user,
    password: await readPassword(values['password-file']),
    out: resolve(values.out!),
    iqOnly: values['iq-only'],
    anchorPublicKeyPem: values['anchor-public-key'] && (await readFile(values['anchor-public-key'], 'utf8')),
    backupTimerUnit: values['backup-timer'],
  });
  printSummary(result);
  process.exit(result.bundle.manifest.verdict === 'pass' && result.verification.valid ? 0 : 1);
}

function printSummary({ bundle, files, verification }: Awaited<ReturnType<typeof qualify>>) {
  const m = bundle.manifest;
  for (const c of m.report.checks)
    process.stdout.write(`${c.status.toUpperCase().padEnd(8)} ${c.id.padEnd(20)} ${c.title}\n`);
  process.stdout.write(`\nVerdict: ${m.verdict}. Recorded as report ${m.id} (Trail seq ${m.checkpoint.seq}).\n`);
  process.stdout.write(`Bundle verification: ${verification.valid ? 'valid' : verification.issues.join('; ')}\n`);
  process.stdout.write(`Files:\n  ${Object.values(files).join('\n  ')}\n`);
}

function usage() {
  process.stderr.write(
    'Usage: qualify-installation --url URL --user NAME [--password-file FILE] [--out DIR] [--iq-only]\n',
  );
  process.stderr.write(
    '       qualify-installation --verify BUNDLE.json --public-key FILE [--anchors anchors.jsonl]\n',
  );
  process.stderr.write(
    '       Optional: --ink-key FILE --anchor-public-key FILE [--ink-tsa URL --ink-tsa-ca FILE --ink-tsa-digest sha256:HEX]\n',
  );
  process.exit(2);
}

if (/qualify-installation\.(ts|js)$/.test(process.argv[1] ?? '')) {
  main().catch(error => {
    process.stderr.write(`IQ/OQ stopped: ${error instanceof Error ? error.message : 'unknown error'}\n`);
    process.exit(1);
  });
}
