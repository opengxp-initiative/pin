// Regenerates node-chain.json: a chain and anchors written through Pin's own TypeScript producer (the chain rule in
// trail-chain.ts and the in-process anchor signer), so the Rust verifier is checked against the producer byte for
// byte. The private key is generated in memory and discarded. tests/chain-conformance.test.ts checks that the
// committed file still matches the producer's rules.
//   node --import tsx crates/pin-chain/tests/fixtures/make-node-fixture.ts
import { generateKeyPairSync, sign } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { LocalAnchorSigner } from '../../../../apps/server/src/anchor-config.ts';
import { GENESIS, linkHash, type ChainLink } from '../../../../apps/server/src/trail-chain.ts';

const { privateKey } = generateKeyPairSync('ed25519');
const signer = new LocalAnchorSigner(privateKey);
// Payloads as store.ts writes them (JSON.stringify of the event), including non-ASCII text and escapes.
const payloads = [
  { type: 'workspace.created', data: { name: 'Demo' } },
  { type: 'run.created', data: { input: 'Prüfplan für Charge 7 — “Synthetic” \u2028 line' } },
  { type: 'gate.decided', data: { reason: 'Tab\tand newline\n', emoji: '\u{1F9EA}' } },
];
let prev = GENESIS;
const links: ChainLink[] = payloads.map((value, index) => {
  const payload = JSON.stringify({ actor: 'admin', ...value });
  const link = { seq: 10 + index * 3, prevHash: prev, hash: linkHash(prev, payload), payload };
  prev = link.hash;
  return link;
});
const head = (link: ChainLink) => ({ seq: link.seq, hash: link.hash });
// The first anchor is what production signs today (RFC 8785, FR-34). The second keeps a statement in the member
// order written before FR-34, which verifiers must still accept for anchors exported then.
const current = await signer.anchor({
  workspace: 'demo',
  tenant: 'demo-org',
  trigger: 'scheduled',
  head: head(links[1]),
});
const legacyStatement = JSON.stringify({
  v: 1,
  type: 'pin.trail-anchor',
  workspace: 'demo',
  tenant: 'demo-org',
  ...head(links[2]),
  anchoredAt: '2026-11-09T12:00:00.000Z',
  trigger: 'scheduled',
  keyId: signer.keyId,
});
const legacy = {
  statement: legacyStatement,
  signature: sign(null, Buffer.from(legacyStatement), privateKey).toString('base64'),
  tsa: null,
};
const fixture = { publicKeyPem: signer.publicPem, keyId: signer.keyId, links, anchors: [current, legacy] };
writeFileSync(new URL('./node-chain.json', import.meta.url), JSON.stringify(fixture, null, 2) + '\n');
