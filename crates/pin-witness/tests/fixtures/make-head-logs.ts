// Regenerates head-logs.json: witness head logs, valid and damaged, that the Rust replay (crates/pin-witness/src/log.rs)
// and the offline TypeScript check (scripts/witness-log.ts) must judge alike. Anchors come from Pin's own signer; the
// private key is generated in memory and discarded.
//   node --import tsx crates/pin-witness/tests/fixtures/make-head-logs.ts
import { generateKeyPairSync } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { LocalAnchorSigner } from '../../../../apps/server/src/anchor-config.ts';
import { GENESIS, sha256 } from '../../../../apps/server/src/trail-chain.ts';

const signer = new LocalAnchorSigner(generateKeyPairSync('ed25519').privateKey);
const anchor = (workspace: string, seq: number) =>
  signer.anchor({
    workspace,
    tenant: 'demo-org',
    trigger: 'scheduled',
    head: { seq, hash: sha256(`${workspace}:${seq}`) },
  });

/** Log lines as the witness writes them: `{n, prev, statement, signature, tsa}`, `prev` chaining the line hashes. */
function log(anchors: Awaited<ReturnType<typeof anchor>>[]) {
  let prev = GENESIS;
  return anchors.map((a, index) => {
    const line = JSON.stringify({ n: index + 1, prev, statement: a.statement, signature: a.signature, tsa: a.tsa });
    prev = sha256(line);
    return line;
  });
}

const lines = log([await anchor('demo', 10), await anchor('other', 5), await anchor('demo', 13)]);
const text = (rows: string[]) => rows.map(row => row + '\n').join('');
const regressed = log([await anchor('demo', 10), await anchor('demo', 7)]);
const edited = (index: number, change: (entry: any) => void) =>
  lines.map((line, i) => {
    if (i !== index) return line;
    const entry = JSON.parse(line);
    change(entry);
    return JSON.stringify(entry);
  });

const cases = [
  { name: 'three entries over two workspaces', text: text(lines), valid: true, entries: 3 },
  { name: 'an empty log', text: '', valid: true, entries: 0 },
  { name: 'CRLF line ends', text: lines.map(row => row + '\r\n').join(''), valid: true, entries: 3 },
  { name: 'a torn last line', text: text(lines).slice(0, -1), valid: false },
  { name: 'a blank line between entries', text: text([lines[0], '', ...lines.slice(1)]), valid: false },
  { name: 'an entry with an unknown member', text: text(edited(1, e => (e.extra = 1))), valid: false },
  { name: 'a broken prev link', text: text(edited(1, e => (e.prev = GENESIS))), valid: false },
  { name: 'a renumbered entry', text: text(edited(2, e => (e.n = 4))), valid: false },
  {
    name: 'a statement changed after signing',
    text: text(edited(0, e => (e.statement = e.statement.replace('"seq":10', '"seq":11')))),
    valid: false,
  },
  { name: 'a removed entry', text: text([lines[0], lines[2]]), valid: false },
  { name: 'a head that goes backwards', text: text(regressed), valid: false },
];
const fixture = { publicKeyPem: signer.publicPem, cases };
writeFileSync(new URL('./head-logs.json', import.meta.url), JSON.stringify(fixture, null, 2) + '\n');
