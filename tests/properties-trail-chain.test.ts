import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import fc from 'fast-check';
import {
  ChainVerifier,
  keyIdOf,
  sha256,
  type AnchorStatement,
  type ChainLink,
  type SignedAnchor,
} from '../apps/server/src/trail-chain.ts';

const GENESIS = '0'.repeat(64);
const { publicKey, privateKey } = generateKeyPairSync('ed25519');

// Events as pin_append_event stores them: hash = sha256(previous hash, newline, payload text).
function chainOf(payloads: string[]): ChainLink[] {
  let previous = GENESIS;
  return payloads.map((payload, index) => {
    const hash = sha256(previous + '\n' + payload);
    const link = { seq: index + 1, prevHash: previous, hash, payload };
    previous = hash;
    return link;
  });
}

function anchorAt(link: ChainLink): SignedAnchor {
  const statement: AnchorStatement = {
    v: 1,
    type: 'pin.trail-anchor',
    workspace: 'w',
    tenant: 't',
    seq: link.seq,
    hash: link.hash,
    anchoredAt: '2030-01-01T00:00:00Z',
    trigger: 'on-demand',
    keyId: keyIdOf(publicKey),
  };
  const text = JSON.stringify(statement);
  return { statement: text, signature: sign(null, Buffer.from(text), privateKey).toString('base64') };
}

const verify = (links: ChainLink[], anchors: SignedAnchor[] = []) => {
  const verifier = new ChainVerifier('w', anchors, publicKey);
  for (const link of links) verifier.add(link);
  return verifier.report();
};

const payloads = fc.array(fc.string({ maxLength: 40 }), { minLength: 1, maxLength: 12 });
const hex = fc.stringMatching(/^[0-9a-f]{64}$/);

// @req INV-07
test('property: any recomputed chain verifies, and its head and event count are reported', () => {
  fc.assert(
    fc.property(payloads, list => {
      const links = chainOf(list);
      const report = verify(links);
      assert.equal(report.valid, true, report.issues.join('; '));
      assert.equal(report.events, list.length);
      assert.equal(report.head?.hash, links.at(-1)!.hash);
    }),
    { numRuns: 200 },
  );
});

// @req INV-07
test('property: any single mutation of an anchored chain is detected', () => {
  const mutations = fc.oneof(
    fc.record({ kind: fc.constant('payload' as const), at: fc.nat(), text: fc.string({ maxLength: 10 }) }),
    fc.record({ kind: fc.constant('hash' as const), at: fc.nat(), text: hex }),
    fc.record({ kind: fc.constant('prev' as const), at: fc.nat(), text: hex }),
    fc.record({ kind: fc.constant('drop' as const), at: fc.nat(), text: fc.constant('') }),
    fc.record({ kind: fc.constant('swap' as const), at: fc.nat(), text: fc.constant('') }),
    fc.record({ kind: fc.constant('truncate' as const), at: fc.nat(), text: fc.constant('') }),
  );
  fc.assert(
    fc.property(fc.array(fc.string({ maxLength: 40 }), { minLength: 2, maxLength: 12 }), mutations, (list, change) => {
      const links = chainOf(list);
      const anchors = [anchorAt(links.at(-1)!)]; // the anchor is what makes truncation visible
      const at = change.at % links.length;
      const copy = links.map(link => ({ ...link }));
      let changed = true;
      if (change.kind === 'payload') {
        changed = copy[at]!.payload !== change.text;
        copy[at]!.payload = change.text;
      } else if (change.kind === 'hash') {
        changed = copy[at]!.hash !== change.text;
        copy[at]!.hash = change.text;
      } else if (change.kind === 'prev') {
        changed = copy[at]!.prevHash !== change.text;
        copy[at]!.prevHash = change.text;
      } else if (change.kind === 'drop') copy.splice(at, 1);
      else if (change.kind === 'truncate')
        copy.length = at; // removes the anchored head
      else {
        const other = (at + 1) % copy.length;
        changed = copy[at]!.hash !== copy[other]!.hash;
        [copy[at], copy[other]] = [copy[other]!, copy[at]!];
      }
      fc.pre(changed);
      assert.equal(verify(copy, anchors).valid, false, `${change.kind} at ${at} went unnoticed`);
    }),
    { numRuns: 400 },
  );
});

// @req INV-07
test('property: an anchor signed by another key never makes a tampered chain look valid', () => {
  fc.assert(
    fc.property(payloads, fc.string({ minLength: 1, maxLength: 10 }), (list, extra) => {
      const links = chainOf(list);
      const forged = anchorAt(links.at(-1)!);
      const tampered = links.map((link, i) => (i === 0 ? { ...link, payload: link.payload + extra } : link));
      assert.equal(verify(tampered, [{ ...forged, signature: Buffer.alloc(64).toString('base64') }]).valid, false);
    }),
    { numRuns: 100 },
  );
});
