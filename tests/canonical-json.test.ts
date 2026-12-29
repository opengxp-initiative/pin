import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import fc from 'fast-check';
import { canonicalJson } from '@pin/core';
import { checkManifestDigest, JCS_SHA256, jsonDigest } from '../apps/server/src/manifest-digest.ts';

import { verifyBundle } from '../apps/server/src/documents.ts';
import { keyIdOf, sha256, type AnchorStatement, type SignedAnchor } from '../apps/server/src/trail-chain.ts';
import { verifyEvidenceBundle } from '../scripts/verify-trail.ts';
import { verifyIqOqBundle } from '../scripts/iq-oq/verify.ts';

const GENESIS = '0'.repeat(64);
// Written out so that no tool can decode the escapes the fixtures below build.
const BS = String.fromCharCode(92);
const { publicKey, privateKey } = generateKeyPairSync('ed25519');

// @req FR-34
test('RFC 8785: the specification example serialises with sorted members, ES numbers and JSON string escapes', () => {
  // Escapes are assembled at run time so that no editor or tool can decode them before the test sees them.
  const u = (hex: string) => `${BS}u${hex}`;
  const input = `{
    "numbers": [333333333.33333329, 1E30, 4.50, 2e-3, 0.000000000000000000000000001],
    "string": "${u('20ac')}$${u('000F')}${u('000a')}A'${u('0042')}${u('0022')}${u('005c')}${BS}${BS}${BS}"${BS}/",
    "literals": [null, true, false]
  }`;
  const expected =
    '{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"' +
    `${String.fromCharCode(0x20ac)}$${u('000f')}${BS}nA'B${BS}"${BS}${BS}${BS}${BS}${BS}"/"}`;
  assert.equal(canonicalJson(JSON.parse(input)), expected);
});

// @req FR-34
test('RFC 8785: numbers follow ECMAScript Number::toString; NaN, Infinity and BigInt are refused', () => {
  const vectors: [number, string][] = [
    [0, '0'],
    [-0, '0'],
    [1, '1'],
    [1.0, '1'],
    [0.1, '0.1'],
    [100, '100'],
    [1e21, '1e+21'],
    [1e-7, '1e-7'],
    [0.000001, '0.000001'],
    [9007199254740992, '9007199254740992'],
    [-9007199254740992, '-9007199254740992'],
    [5e-324, '5e-324'],
    [1.7976931348623157e308, '1.7976931348623157e+308'],
    [333333333.33333329, '333333333.3333333'],
    [-1e-5, '-0.00001'],
  ];
  for (const [value, text] of vectors) assert.equal(canonicalJson(value), text, `${value}`);
  for (const value of [NaN, Infinity, -Infinity]) assert.throws(() => canonicalJson({ n: value }), TypeError);
  assert.throws(() => canonicalJson([1n]), TypeError);
});

// @req FR-34
test('RFC 8785: strings escape as JSON.stringify does, and a lone surrogate is refused', () => {
  assert.equal(canonicalJson('\u0000\u001f\u007f"\\/\b\f\n\r\t'), '"\\u0000\\u001f\u007f\\"\\\\/\\b\\f\\n\\r\\t"');
  assert.equal(canonicalJson('é€😀'), '"é€😀"');
  for (const broken of ['\ud83d', 'a\udc00b', { '\ud800': 1 }, ['\udfff']])
    assert.throws(() => canonicalJson(broken), /Lone surrogate/);
});

// @req FR-34
test('RFC 8785: member names sort by UTF-16 code units, so a surrogate pair precedes U+FB33', () => {
  const input = {
    '€': 'Euro Sign',
    '\r': 'Carriage Return',
    דּ: 'Hebrew Letter Dalet With Dagesh',
    '1': 'One',
    '😀': 'Emoji: Grinning Face',
    '\u0080': 'Control',
    ö: 'Latin Small Letter O With Diaeresis',
  };
  const expected =
    '{"\\r":"Carriage Return","1":"One","\u0080":"Control","ö":"Latin Small Letter O With Diaeresis",' +
    '"€":"Euro Sign","😀":"Emoji: Grinning Face","דּ":"Hebrew Letter Dalet With Dagesh"}';
  assert.equal(canonicalJson(input), expected);
  // Code units, not locale collation: upper case and punctuation sort before lower case.
  assert.equal(canonicalJson({ b: 1, B: 2, _b: 3, 'b-1': 4, b1: 5 }), '{"B":2,"_b":3,"b":1,"b-1":4,"b1":5}');
});

// @req FR-34
test('canonical JSON: nested objects sort at every level, arrays keep order, undefined members are dropped', () => {
  const value = { b: 1, a: { d: [1, { z: 1, y: 2 }, undefined], c: undefined, e: null }, f: new Date(0) };
  assert.equal(
    canonicalJson(value),
    '{"a":{"d":[1,{"y":2,"z":1},null],"e":null},"b":1,"f":"1970-01-01T00:00:00.000Z"}',
  );
  assert.equal(canonicalJson(undefined), 'null');
  assert.equal(canonicalJson([]), '[]');
  assert.equal(canonicalJson({}), '{}');
  const pretty = JSON.stringify(JSON.parse('{"x": [1, 2], "a": {"q": 1.50, "p": "t"}}'), null, 2);
  assert.equal(canonicalJson(JSON.parse(pretty)), '{"a":{"p":"t","q":1.5},"x":[1,2]}');
});

// @req FR-34
test('property: canonical JSON is stable under key order, re-parsing and formatting, and preserves the value', () => {
  fc.assert(
    fc.property(fc.jsonValue(), value => {
      const text = canonicalJson(value);
      assert.deepEqual(JSON.parse(text), JSON.parse(JSON.stringify(value)));
      assert.equal(canonicalJson(JSON.parse(text)), text);
      assert.equal(canonicalJson(JSON.parse(JSON.stringify(value, null, 2))), text);
      assert.equal(canonicalJson(reversed(value)), text);
    }),
    { numRuns: 300 },
  );
});

// @req FR-34 M2-6
test('two manifests with equal content and different key order have one digest; other schemes are refused', () => {
  const manifest = { version: 1, digestScheme: JCS_SHA256, run: { id: 'r1', status: 'completed' }, events: [] };
  const reordered = { events: [], run: { status: 'completed', id: 'r1' }, digestScheme: JCS_SHA256, version: 1 };
  const digest = jsonDigest(manifest);
  assert.equal(jsonDigest(reordered), digest);
  assert.notEqual(digest, sha256(JSON.stringify(reordered)), 'the fixture has an order JSON.stringify would keep');
  assert.deepEqual(checkManifestDigest(reordered, digest), { scheme: JCS_SHA256, issues: [] });
  assert.deepEqual(checkManifestDigest({ ...manifest, version: 2 }, digest), {
    scheme: null,
    issues: ['Manifest integrity mismatch'],
  });
  const undeclared = { version: 1, run: { id: 'r1' } };
  assert.deepEqual(checkManifestDigest(undeclared, jsonDigest(undeclared)).issues, ['Unknown manifest digest scheme']);
  assert.deepEqual(checkManifestDigest({ ...manifest, digestScheme: 'json-sha256' }, digest).issues, [
    'Unknown manifest digest scheme',
  ]);
  assert.deepEqual(checkManifestDigest(manifest, undefined).issues, ['Manifest digest missing']);
  // Configuration, criteria and result digests use the same canonical form.
  assert.equal(
    jsonDigest({ route: { version: 2, route: 'test' }, mode: 'chat' }),
    jsonDigest({ mode: 'chat', route: { route: 'test', version: 2 } }),
  );
  assert.equal(jsonDigest({ a: 1 }), sha256('{"a":1}'));
});

// @req FR-34 M2-6 FR-04
test('an evidence bundle verifies online and offline after re-serialisation, and an edit is detected', () => {
  const bundle = evidenceBundle();
  const reserialised = { ...bundle, manifest: JSON.parse(canonicalJson(bundle.manifest)) };
  assert.notEqual(JSON.stringify(reserialised.manifest), JSON.stringify(bundle.manifest), 'order changed');
  const verified = verifyBundle(reserialised);
  assert.equal(verified.valid, true, verified.issues.join('; '));
  assert.equal(verified.digestScheme, JCS_SHA256);
  const offline = verifyEvidenceBundle(reserialised, [bundle.attestation.anchor], publicKey);
  assert.equal(offline.valid, true, offline.issues.join('; '));
  assert.equal(offline.digestScheme, JCS_SHA256);
  const tampered = { ...bundle, manifest: { ...bundle.manifest, erased: true } };
  assert.deepEqual(verifyBundle(tampered).issues, ['Manifest integrity mismatch']);
  const undeclared = { ...bundle, manifest: { ...bundle.manifest, digestScheme: undefined } };
  assert.deepEqual(verifyBundle(undeclared).issues, ['Unknown manifest digest scheme']);
});

// @req FR-34 FR-28
test('an IQ/OQ bundle verifies after a round trip through a pretty-printed file; an edit is detected', () => {
  const report = { runner: { version: 'pin-qualify/0.1.0' }, qualificationWorkspace: null, checks: [{ id: 'IQ-X' }] };
  const checkpoint = { seq: 7, hash: sha256('head') };
  const record = {
    id: 'rep-1',
    workspace: 'w',
    report,
    resultDigest: jsonDigest(report),
    verdict: 'pass',
    checkpoint,
    anchor: anchorOf(checkpoint),
  };
  const manifest = { version: 1, kind: 'pin.iq-oq', digestScheme: JCS_SHA256, ...record };
  const bundle = { manifest, manifestDigest: jsonDigest(manifest) };
  const fromFile = JSON.parse(JSON.stringify(reversed(bundle), null, 2));
  const verdict = verifyIqOqBundle(fromFile, publicKey);
  assert.equal(verdict.valid, true, verdict.issues.join('; '));
  assert.equal(verdict.digestScheme, JCS_SHA256);
  const edited = { ...fromFile, manifest: { ...fromFile.manifest, verdict: 'fail' } };
  assert.deepEqual(verifyIqOqBundle(edited, publicKey).issues, ['Manifest digest does not match the manifest']);
});

/** An evidence bundle shaped as the server exports it (format v2, attested by its export event). */
function evidenceBundle() {
  const payload = 'synthetic payload';
  const hash = sha256(GENESIS + '\n' + payload);
  const content = Buffer.from('synthetic source');
  const manifest: Record<string, unknown> = {
    version: 2,
    digestScheme: JCS_SHA256,
    erased: false,
    checkpoint: { seq: 1, hash },
    run: { id: 'r1', workspace: 'w', status: 'completed' },
    events: [{ seq: 1, prevHash: GENESIS, hash, payload }],
    contents: [{ id: 's1', digest: sha256(content) }],
    gaps: [],
  };
  const digest = jsonDigest(manifest);
  const exported = JSON.stringify({
    workspace: 'w',
    runId: 'r1',
    type: 'evidence.exported',
    data: { manifestDigest: digest },
  });
  const exportHash = sha256(hash + '\n' + exported);
  return {
    manifest: manifest as any,
    manifestDigest: digest,
    contents: [{ id: 's1', rawBase64: content.toString('base64') }],
    attestation: {
      event: { seq: 2, prevHash: hash, hash: exportHash, payload: exported },
      anchor: anchorOf({ seq: 2, hash: exportHash }),
    },
  };
}

function anchorOf(head: { seq: number; hash: string }): SignedAnchor {
  const statement: AnchorStatement = {
    v: 1,
    type: 'pin.trail-anchor',
    workspace: 'w',
    tenant: 't',
    seq: head.seq,
    hash: head.hash,
    anchoredAt: '2030-01-01T00:00:00Z',
    trigger: 'evidence-export',
    keyId: keyIdOf(publicKey),
  };
  const text = canonicalJson(statement);
  return { statement: text, signature: sign(null, Buffer.from(text), privateKey).toString('base64') };
}

/** The same JSON value with every object's members in reverse order. */
function reversed(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reversed);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .reverse()
        .map(([k, v]) => [k, reversed(v)]),
    );
  return value;
}
