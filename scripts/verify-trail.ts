import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import type { KeyObject } from 'node:crypto';
import pg from 'pg';
import { authenticateBundle } from '../apps/server/src/attestation.ts';
import { verifyBundle } from '../apps/server/src/documents.ts';
import {
  keyIdOf,
  openAnchor,
  parseAnchorFile,
  publicKeyFromPem,
  verifyStoredChain,
  type ChainReport,
  type SignedAnchor,
} from '../apps/server/src/trail-chain.ts';
import { tokenCovers } from '../apps/server/src/tsa.ts';
import { verifyHeadLog } from './witness-log.ts';

/**
 * Independent Trail verification. Trusts only the anchor export file and the anchor public key, never the database
 * or the server: the chain is recomputed from stored payloads and checked against every anchor signed by that key.
 *
 *   node --import tsx scripts/verify-trail.ts --anchors anchors.jsonl --public-key anchor-key-<id>.pub --database
 *     [--workspace <id>]   (connection string from PIN_VERIFY_DATABASE_URL; never on the command line)
 *   node --import tsx scripts/verify-trail.ts --anchors anchors.jsonl --public-key anchor-key-<id>.pub --bundle evidence.json
 *   Either form also takes --witness-log heads-<keyId>.jsonl (the anchor witness's own log, copied off its volume):
 *   its hash chain is checked, its anchors join the check, and every app-exported anchor must appear in it.
 *
 * Exits 0 when everything verifies, 1 when something does not, 2 on a usage error.
 */
export type Verdict = { valid: boolean; issues: string[]; [key: string]: unknown };

/** Verifies every stored workspace chain (or one) against the signed anchors. */
export async function verifyDatabase(db: pg.Pool, anchors: SignedAnchor[], key: KeyObject, workspace?: string) {
  const stored = (await db.query('SELECT DISTINCT workspace FROM events ORDER BY workspace')).rows.map(
    r => r.workspace,
  );
  const anchored = new Set(anchors.map(workspaceOf).filter((w): w is string => Boolean(w)));
  const names = workspace ? [workspace] : [...new Set([...stored, ...anchored])].sort();
  const chains: ChainReport[] = [];
  for (const name of names) chains.push(await verifyStoredChain(db, name, anchors, key));
  const issues = chains.flatMap(chain => chain.issues.map(issue => `${chain.workspace}: ${issue}`));
  return { valid: issues.length === 0, issues, keyId: keyIdOf(key), chains, timestamps: timestampSummary(anchors) };
}

/**
 * Verifies an evidence bundle: its own integrity, and that its manifest is authenticated. Format v2 carries an
 * attestation (the committed `evidence.exported` event naming the manifest digest, and an anchor signing exactly
 * that event). Format v1 signed only the checkpoint, so its manifest is reported as not authenticated: never a pass.
 */
export function verifyEvidenceBundle(bundle: any, anchors: SignedAnchor[], key: KeyObject): Verdict {
  const integrity = verifyBundle(bundle);
  const issues = [...integrity.issues];
  const manifest = bundle?.manifest ?? {};
  const workspace = manifest.run?.workspace;
  // Offline there is nothing else to authenticate the manifest by, so a format that cannot never passes.
  const signed = authenticateBundle(bundle, 'evidence', key);
  if (signed.unauthenticated) issues.push(signed.unauthenticated);
  issues.push(...signed.issues);
  const anchor = signed.anchor;
  if (anchor && !anchors.some(a => a.signature === anchor.signature))
    issues.push('Bundle anchor is not in the anchor export');
  // Bundle events are a subset of the chain; any that sit at an anchored position must carry the anchored hash.
  const anchoredHashes = new Map<number, string>();
  for (const anchor of anchors) {
    const opened = openAnchor(anchor, key);
    if (!opened.problem && opened.statement.workspace === workspace)
      anchoredHashes.set(opened.statement.seq, opened.statement.hash);
  }
  for (const event of manifest.events ?? [])
    if (anchoredHashes.has(event.seq) && anchoredHashes.get(event.seq) !== event.hash)
      issues.push(`Event ${event.seq}: hash differs from the signed anchor`);
  return {
    valid: issues.length === 0,
    issues,
    keyId: keyIdOf(key),
    workspace,
    format: manifest.version,
    manifestAuthenticated: signed.authenticated,
    anchorsChecked: anchoredHashes.size,
    digestScheme: integrity.digestScheme,
    limits: integrity.limits,
  };
}

/** RFC 3161 tokens are checked structurally here; the TSA signature needs `openssl ts -verify` (see the docs). */
function timestampSummary(anchors: SignedAnchor[]) {
  const stamped = anchors.filter(a => a.tsa?.token);
  return {
    stamped: stamped.length,
    failed: anchors.filter(a => a.tsa?.error).length,
    coveringImprint: stamped.filter(a => tokenCovers(a.statement, a.tsa!.token!)).length,
  };
}

/**
 * Joins the witness log with the app's export. Every anchor the app exported under this key must be in the witness
 * log: the witness signs nothing it does not log, so one that is missing was not signed by this witness.
 */
export function withWitnessLog(text: string, exported: SignedAnchor[], key: KeyObject) {
  const log = verifyHeadLog(text, key);
  const logged = new Set(log.anchors.map(a => a.signature));
  const keyId = keyIdOf(key);
  const foreign = exported.filter(a => !logged.has(a.signature) && keyIdIn(a) === keyId);
  const issues = [...log.issues];
  if (foreign.length) issues.push(`${foreign.length} exported anchor(s) are not in the witness log`);
  const extra = exported.filter(a => !logged.has(a.signature));
  return { ...log, issues, valid: issues.length === 0, anchors: [...log.anchors, ...extra] };
}

const keyIdIn = (anchor: SignedAnchor) => {
  try {
    return JSON.parse(anchor.statement).keyId as string;
  } catch {
    return undefined;
  }
};

const workspaceOf = (anchor: SignedAnchor) => {
  try {
    return JSON.parse(anchor.statement).workspace as string;
  } catch {
    return undefined;
  }
};

async function main() {
  const { values } = parseArgs({
    options: {
      anchors: { type: 'string' },
      'public-key': { type: 'string' },
      database: { type: 'boolean' },
      workspace: { type: 'string' },
      bundle: { type: 'string' },
      'witness-log': { type: 'string' },
    },
  });
  if (!values.anchors || !values['public-key'] || values.database === Boolean(values.bundle)) {
    process.stderr.write('Usage: verify-trail.ts --anchors FILE --public-key FILE (--database | --bundle FILE)\n');
    process.exit(2);
  }
  const key = publicKeyFromPem(await readFile(values['public-key'], 'utf8'));
  const parsed = parseAnchorFile(await readFile(values.anchors, 'utf8'));
  const witness = values['witness-log']
    ? withWitnessLog(await readFile(values['witness-log'], 'utf8'), parsed.anchors, key)
    : null;
  const anchors = witness ? witness.anchors : parsed.anchors;
  const verdict: Verdict = values.bundle
    ? verifyEvidenceBundle(JSON.parse(await readFile(values.bundle, 'utf8')), anchors, key)
    : await withDatabase(db => verifyDatabase(db, anchors, key, values.workspace));
  verdict.issues.push(...parsed.problems.map(p => `Anchor file: ${p}`));
  if (witness) {
    verdict.witnessLog = { entries: witness.entries, heads: witness.heads };
    verdict.issues.push(...witness.issues.map(i => `Witness log: ${i}`));
  }
  verdict.valid = verdict.issues.length === 0;
  process.stdout.write(JSON.stringify(verdict, null, 2) + '\n');
  process.exit(verdict.valid ? 0 : 1);
}

async function withDatabase<T>(work: (db: pg.Pool) => Promise<T>) {
  const url = process.env.PIN_VERIFY_DATABASE_URL;
  if (!url) {
    process.stderr.write('Set PIN_VERIFY_DATABASE_URL (a read-only role is enough)\n');
    process.exit(2);
  }
  const db = new pg.Pool({ connectionString: url, max: 1 });
  try {
    return await work(db);
  } finally {
    await db.end();
  }
}

if (process.argv[1]?.endsWith('verify-trail.ts')) await main();
