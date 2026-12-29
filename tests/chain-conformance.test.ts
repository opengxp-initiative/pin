// The committed cross-language fixtures stay what Pin's producer writes and what both verifiers agree on:
// crates/pin-chain reads node-chain.json, crates/pin-witness reads head-logs.json, and so does this file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { canonicalJson } from '@pin/core';
import { GENESIS, linkHash, openAnchor, publicKeyFromPem } from '../apps/server/src/trail-chain.ts';
import { verifyHeadLog } from '../scripts/witness-log.ts';

const read = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));

// @req FR-36 INV-07 FR-04
test('the Rust chain fixture is a chain and anchors as the TypeScript producer writes them', () => {
  const fixture = read('../crates/pin-chain/tests/fixtures/node-chain.json');
  const key = publicKeyFromPem(fixture.publicKeyPem);
  let prev = GENESIS;
  for (const link of fixture.links) {
    assert.equal(link.prevHash, prev, `event ${link.seq} follows its predecessor`);
    assert.equal(link.hash, linkHash(link.prevHash, link.payload), `event ${link.seq} has the chain rule's hash`);
    prev = link.hash;
  }
  // The payloads keep the text that byte-for-byte hashing is most likely to get wrong: a raw U+2028 (which
  // JSON.stringify leaves unescaped), escaped control characters and a character outside the BMP.
  const payloads = fixture.links.map((link: { payload: string }) => link.payload).join('');
  for (const hard of [' ', '\\t', '\\n', '\u{1F9EA}', 'ü'])
    assert.ok(payloads.includes(hard), `the corpus keeps ${JSON.stringify(hard)}`);
  const [current, legacy] = fixture.anchors;
  for (const anchor of fixture.anchors) assert.equal(openAnchor(anchor, key).problem, undefined);
  // One anchor as production signs it now (RFC 8785), one in the member order written before FR-34.
  assert.equal(current.statement, canonicalJson(JSON.parse(current.statement)));
  assert.notEqual(legacy.statement, canonicalJson(JSON.parse(legacy.statement)));
});

// @req FR-36 INV-07
test('the offline head-log check judges every shared head log as the witness replay does', () => {
  const fixture = read('../crates/pin-witness/tests/fixtures/head-logs.json');
  const key = publicKeyFromPem(fixture.publicKeyPem);
  for (const item of fixture.cases) {
    const checked = verifyHeadLog(item.text, key);
    assert.equal(checked.valid, item.valid, `${item.name}: ${checked.issues.join('; ')}`);
    if (item.valid) assert.equal(checked.entries, item.entries, item.name);
  }
});
