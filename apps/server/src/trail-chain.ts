import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import type pg from 'pg';

/**
 * Pure Trail chain and anchor checks, shared by the server and scripts/verify-trail.ts. Nothing here trusts the
 * database: a chain is recomputed from stored payloads and compared with anchors whose Ed25519 signature verifies.
 */
export type ChainLink = { seq: number; prevHash: string; hash: string; payload: string };
/** The signed text. `statement` is kept as the exact JSON string that was signed, so no canonicalisation is needed. */
export type SignedAnchor = { statement: string; signature: string; tsa?: TsaStamp | null };
export type TsaStamp = { url: string; token?: string; error?: string };
export type AnchorStatement = {
  v: 1;
  type: 'pin.trail-anchor';
  workspace: string;
  tenant: string;
  seq: number;
  hash: string;
  anchoredAt: string;
  trigger: 'scheduled' | 'on-demand' | 'evidence-export';
  keyId: string;
};
export type ChainReport = {
  workspace: string;
  valid: boolean;
  events: number;
  head: { seq: number; hash: string } | null;
  anchorsChecked: number;
  anchorsUnverifiable: number;
  latestAnchor: { seq: number; hash: string; anchoredAt: string } | null;
  unanchoredEvents: number;
  issues: string[];
};

/** The previous hash of a workspace's first event (pin_append_event, migration 0014). */
export const GENESIS = '0'.repeat(64);
const MAX_ISSUES = 50;
const PAGE = 1000;

export const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

/** The chain rule, as pin_append_event computes it: an event's hash covers the previous hash and its stored payload. */
export const linkHash = (prevHash: string, payload: string) => sha256(prevHash + '\n' + payload);

/** Whether a stored link follows `previous` and its hash matches its payload. */
export const linkIntact = (link: ChainLink, previous: string) =>
  link.prevHash === previous && linkHash(link.prevHash, link.payload) === link.hash;

/** Key id: the first 16 hex digits of the SHA-256 of the DER public key. */
export function keyIdOf(publicKey: KeyObject) {
  return sha256(publicKey.export({ type: 'spki', format: 'der' })).slice(0, 16);
}

export const publicKeyFromPem = (pem: string) => createPublicKey(pem);

/** Returns the statement when the signature verifies with this key, otherwise why it does not. */
export function openAnchor(anchor: SignedAnchor, publicKey: KeyObject, keyId = keyIdOf(publicKey)) {
  let statement: AnchorStatement;
  try {
    statement = JSON.parse(anchor.statement);
  } catch {
    return { problem: 'unreadable statement' as const };
  }
  if (statement.type !== 'pin.trail-anchor' || statement.v !== 1) return { problem: 'unknown statement type' as const };
  if (statement.keyId !== keyId) return { statement, problem: 'unknown key' as const };
  const ok = verify(null, Buffer.from(anchor.statement), publicKey, Buffer.from(anchor.signature, 'base64'));
  return ok ? { statement } : { statement, problem: 'invalid signature' as const };
}

/** Where a signed bundle (evidence, IQ/OQ) says the Trail stood when it was made. */
export type Checkpoint = { workspace: unknown; seq: unknown; hash: unknown };

/**
 * The rule every signed bundle shares: its anchor opens with the key and signs exactly the bundle's checkpoint
 * (workspace, sequence and hash). The issue, or undefined when the anchor signs the checkpoint.
 */
export function checkpointAnchorIssue(
  anchor: SignedAnchor,
  publicKey: KeyObject,
  checkpoint: Checkpoint,
  /** What the anchor should sign, as the failure names it. */
  signed = 'the bundle checkpoint',
) {
  const opened = openAnchor(anchor, publicKey);
  if (opened.problem) return `Anchor rejected: ${opened.problem}`;
  const s = opened.statement;
  if (s.workspace !== checkpoint.workspace || s.seq !== checkpoint.seq || s.hash !== checkpoint.hash)
    return `Anchor does not sign ${signed}`;
  return undefined;
}

/** Recomputes one workspace chain link by link and checks it against every anchor that verifies with the key. */
export class ChainVerifier {
  private count = 0;
  private head: ChainReport['head'] = null;
  private issues: string[] = [];
  private expected = new Map<number, AnchorStatement>();
  /** Number of chain events up to and including each anchored event that was found. */
  private seen = new Map<number, number>();
  private checked = 0;
  private unverifiable = 0;
  private latest: AnchorStatement | null = null;

  /** `previous` is the expected prior hash of the first link; null accepts the first link's own (a segment check). */
  constructor(
    private workspace: string,
    anchors: SignedAnchor[],
    publicKey: KeyObject,
    private previous: string | null = GENESIS,
  ) {
    const keyId = keyIdOf(publicKey);
    for (const anchor of anchors) this.admit(anchor, publicKey, keyId);
  }

  add(link: ChainLink) {
    this.count++;
    if (this.previous !== null && link.prevHash !== this.previous)
      this.issue(`Event ${link.seq}: previous hash does not link to the chain`);
    if (linkHash(link.prevHash, link.payload) !== link.hash)
      this.issue(`Event ${link.seq}: hash does not match its payload`);
    const anchored = this.expected.get(link.seq);
    if (anchored) {
      this.seen.set(link.seq, this.count);
      if (anchored.hash !== link.hash) this.issue(`Event ${link.seq}: hash differs from the signed anchor`);
    }
    this.previous = link.hash;
    this.head = { seq: link.seq, hash: link.hash };
  }

  report(): ChainReport {
    for (const seq of this.expected.keys())
      if (!this.seen.has(seq)) this.issue(`Anchored event ${seq} is missing from the chain`);
    const latest = this.latest;
    return {
      workspace: this.workspace,
      valid: this.issues.length === 0,
      events: this.count,
      head: this.head,
      anchorsChecked: this.checked,
      anchorsUnverifiable: this.unverifiable,
      latestAnchor: latest && { seq: latest.seq, hash: latest.hash, anchoredAt: latest.anchoredAt },
      unanchoredEvents: this.count - ((latest && this.seen.get(latest.seq)) ?? 0),
      issues: this.issues,
    };
  }

  private admit(anchor: SignedAnchor, publicKey: KeyObject, keyId: string) {
    const opened = openAnchor(anchor, publicKey, keyId);
    if (opened.statement && opened.statement.workspace !== this.workspace) return;
    if (opened.problem === 'unknown key') return void this.unverifiable++;
    if (opened.problem) return this.issue(`Anchor rejected: ${opened.problem}`);
    const statement = opened.statement;
    const prior = this.expected.get(statement.seq);
    if (prior && prior.hash !== statement.hash) this.issue(`Two signed anchors disagree at event ${statement.seq}`);
    this.expected.set(statement.seq, statement);
    this.checked++;
    if (!this.latest || statement.seq > this.latest.seq) this.latest = statement;
  }

  private issue(message: string) {
    if (this.issues.length < MAX_ISSUES) this.issues.push(message);
  }
}

/**
 * Streams one workspace's stored chain in order, after `after` and up to `upTo`. Reads the hashed payload text, never
 * decrypted data. `each` returning false stops the read.
 */
export async function readChain(
  db: pg.Pool | pg.PoolClient,
  workspace: string,
  each: (link: ChainLink) => unknown,
  after = 0,
  upTo = Number.MAX_SAFE_INTEGER,
) {
  for (;;) {
    const rows = (
      await db.query(
        'SELECT seq,prev_hash,hash,payload_text FROM events WHERE workspace=$1 AND seq>$2 AND seq<=$3 ORDER BY seq LIMIT $4',
        [workspace, after, upTo, PAGE],
      )
    ).rows;
    for (const row of rows)
      if (each({ seq: Number(row.seq), prevHash: row.prev_hash, hash: row.hash, payload: row.payload_text }) === false)
        return;
    if (rows.length < PAGE) return;
    after = Number(rows[rows.length - 1].seq);
  }
}

/** The committed head of one workspace chain, read without loading or decrypting any other event. */
export async function chainHead(db: pg.Pool | pg.PoolClient, workspace: string) {
  const row = (await db.query('SELECT seq,hash FROM events WHERE workspace=$1 ORDER BY seq DESC LIMIT 1', [workspace]))
    .rows[0];
  return row ? { seq: Number(row.seq), hash: row.hash as string } : undefined;
}

/** One stored link by sequence number. A seq that is not an integer (from a caller's manifest) matches nothing. */
export async function chainLinkAt(db: pg.Pool | pg.PoolClient, workspace: string, seq: unknown) {
  if (!Number.isSafeInteger(seq)) return undefined;
  const row = (await db.query('SELECT seq,hash FROM events WHERE workspace=$1 AND seq=$2', [workspace, seq])).rows[0];
  return row ? { seq: Number(row.seq), hash: row.hash as string } : undefined;
}

/** Verifies a stored workspace chain against the given anchors. */
export async function verifyStoredChain(
  db: pg.Pool | pg.PoolClient,
  workspace: string,
  anchors: SignedAnchor[],
  publicKey: KeyObject,
) {
  const verifier = new ChainVerifier(workspace, anchors, publicKey);
  await readChain(db, workspace, link => verifier.add(link));
  return verifier.report();
}

/** Parses an append-only anchor export (one JSON object per line). A torn last line is reported, not fatal. */
export function parseAnchorFile(text: string) {
  const anchors: SignedAnchor[] = [];
  const problems: string[] = [];
  text.split('\n').forEach((line, index) => {
    if (!line.trim()) return;
    try {
      const value = JSON.parse(line);
      if (typeof value.statement === 'string' && typeof value.signature === 'string') anchors.push(value);
      else problems.push(`Line ${index + 1}: not an anchor`);
    } catch {
      problems.push(`Line ${index + 1}: unreadable`);
    }
  });
  return { anchors, problems };
}
