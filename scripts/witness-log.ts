import type { KeyObject } from 'node:crypto';
import { GENESIS, openAnchor, sha256, type SignedAnchor } from '../apps/server/src/trail-chain.ts';

/**
 * Independent check of the anchor witness's head log (`heads-<keyId>.jsonl`, crates/pin-witness/src/log.rs): entry
 * numbers count up from 1, each `prev` is the SHA-256 of the previous line, every anchor verifies with the pinned
 * key, and each workspace's signed sequence only grows under one tenant. The Rust `pin-witness verify-log` checks
 * the same rules (and RFC 3161 tokens).
 */
export function verifyHeadLog(text: string, key: KeyObject) {
  const issues: string[] = [];
  const anchors: SignedAnchor[] = [];
  const heads = new Map<string, { seq: number; tenant: string }>();
  if (text && !text.endsWith('\n')) issues.push('The last line is torn (no newline)');
  let tip = GENESIS;
  // Lines as the Rust reader sees them: split at LF, the final empty piece dropped, one trailing CR removed. A blank
  // line is an unreadable entry, never skipped.
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  lines.forEach((raw, index) => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    const n = index + 1;
    const entry = readEntry(line);
    if (!entry) return void issues.push(`Entry ${n}: unreadable`);
    if (entry.n !== n || entry.prev !== tip) issues.push(`Entry ${n}: breaks the log chain`);
    tip = sha256(line);
    const anchor: SignedAnchor = { statement: entry.statement, signature: entry.signature, tsa: entry.tsa ?? null };
    const opened = openAnchor(anchor, key);
    if (opened.problem) return void issues.push(`Entry ${n}: ${opened.problem}`);
    const s = opened.statement;
    const last = heads.get(s.workspace);
    if (last && (s.seq <= last.seq || s.tenant !== last.tenant))
      issues.push(`Entry ${n}: does not extend the previous head of ${s.workspace}`);
    heads.set(s.workspace, { seq: s.seq, tenant: s.tenant });
    anchors.push(anchor);
  });
  return { valid: issues.length === 0, issues, entries: lines.length, anchors, heads: Object.fromEntries(heads) };
}

const members = new Set(['n', 'prev', 'statement', 'signature', 'tsa']);

/** One log entry, or undefined when the line is not exactly one (unknown members included, as the witness refuses). */
function readEntry(line: string): any {
  try {
    const entry = JSON.parse(line);
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined;
    return Object.keys(entry).every(key => members.has(key)) ? entry : undefined;
  } catch {
    return undefined;
  }
}
