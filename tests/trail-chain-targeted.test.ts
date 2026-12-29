// Example-based checks for trail-chain.ts that pin down each rejection reason, the report fields and the stored-chain
// readers. The property tests show that tampering is caught; these show it is caught for the stated reason.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import {
  ChainVerifier,
  GENESIS as GENESIS_HASH,
  chainHead,
  chainLinkAt,
  keyIdOf,
  linkHash,
  linkIntact,
  openAnchor,
  parseAnchorFile,
  publicKeyFromPem,
  readChain,
  sha256,
  verifyStoredChain,
  type AnchorStatement,
  type ChainLink,
  type SignedAnchor,
} from '../apps/server/src/trail-chain.ts';
import { TestService, testEvent } from './harness.ts';

const GENESIS = '0'.repeat(64);
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const other = generateKeyPairSync('ed25519');

function chainOf(count: number, previous = GENESIS, firstSeq = 1): ChainLink[] {
  return Array.from({ length: count }, (_, index) => {
    const payload = `{"event":${firstSeq + index}}`;
    const hash = sha256(previous + '\n' + payload);
    const link = { seq: firstSeq + index, prevHash: previous, hash, payload };
    previous = hash;
    return link;
  });
}

function signed(fields: Partial<AnchorStatement>, key: KeyObject = privateKey, keyOwner = publicKey): SignedAnchor {
  const statement = {
    v: 1,
    type: 'pin.trail-anchor',
    workspace: 'w',
    tenant: 't',
    seq: 1,
    hash: GENESIS,
    anchoredAt: '2030-01-01T00:00:00Z',
    trigger: 'on-demand',
    keyId: keyIdOf(keyOwner),
    ...fields,
  };
  const text = JSON.stringify(statement);
  return { statement: text, signature: sign(null, Buffer.from(text), key).toString('base64') };
}
const anchorAt = (link: ChainLink, fields: Partial<AnchorStatement> = {}) =>
  signed({ seq: link.seq, hash: link.hash, ...fields });

function verify(links: ChainLink[], anchors: SignedAnchor[] = [], previous?: string | null) {
  const verifier = new ChainVerifier('w', anchors, publicKey, previous);
  for (const link of links) verifier.add(link);
  return verifier.report();
}

// @req INV-07
test('the key id is the first 16 hex digits of the SHA-256 of the DER public key, and PEM round-trips', () => {
  const der = publicKey.export({ type: 'spki', format: 'der' });
  assert.equal(keyIdOf(publicKey), sha256(der).slice(0, 16));
  assert.match(keyIdOf(publicKey), /^[0-9a-f]{16}$/);
  assert.notEqual(keyIdOf(publicKey), keyIdOf(other.publicKey));
  const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  assert.equal(keyIdOf(publicKeyFromPem(pem)), keyIdOf(publicKey));
});

// @req INV-07
test('an anchor opens only as a version 1 Pin anchor signed by the expected key', () => {
  const good = signed({ seq: 4 });
  assert.deepEqual(openAnchor(good, publicKey).statement?.seq, 4);
  assert.equal(openAnchor(good, publicKey).problem, undefined);
  assert.deepEqual(openAnchor({ statement: '{not json', signature: '' }, publicKey), {
    problem: 'unreadable statement',
  });
  for (const fields of [{ type: 'other' as never }, { v: 2 as never }, { type: 'other' as never, v: 2 as never }])
    assert.deepEqual(openAnchor(signed(fields), publicKey), { problem: 'unknown statement type' });
  const foreign = signed({}, other.privateKey, other.publicKey);
  assert.equal(openAnchor(foreign, publicKey).problem, 'unknown key');
  assert.equal(openAnchor(foreign, publicKey).statement?.keyId, keyIdOf(other.publicKey));
  const forged = { ...good, signature: sign(null, Buffer.from(good.statement), other.privateKey).toString('base64') };
  assert.equal(openAnchor(forged, publicKey).problem, 'invalid signature');
  assert.equal(openAnchor(forged, publicKey).statement?.seq, 4);
  // An explicit key id overrides the one derived from the key.
  assert.equal(openAnchor(good, publicKey, 'feedfeedfeedfeed').problem, 'unknown key');
});

// @req INV-07
test('a clean anchored chain reports its head, anchors and the events after the latest anchor', () => {
  const links = chainOf(5);
  const report = verify(links, [anchorAt(links[1]!), anchorAt(links[3]!)]);
  assert.deepEqual(report, {
    workspace: 'w',
    valid: true,
    events: 5,
    head: { seq: 5, hash: links[4]!.hash },
    anchorsChecked: 2,
    anchorsUnverifiable: 0,
    latestAnchor: { seq: 4, hash: links[3]!.hash, anchoredAt: '2030-01-01T00:00:00Z' },
    unanchoredEvents: 1,
    issues: [],
  });
  // Anchors given out of order: the highest sequence is still the latest.
  assert.equal(verify(links, [anchorAt(links[3]!), anchorAt(links[1]!)]).latestAnchor?.seq, 4);
});

// @req INV-07
test('an empty chain without anchors is valid and reports nothing anchored', () => {
  assert.deepEqual(verify([]), {
    workspace: 'w',
    valid: true,
    events: 0,
    head: null,
    anchorsChecked: 0,
    anchorsUnverifiable: 0,
    latestAnchor: null,
    unanchoredEvents: 0,
    issues: [],
  });
  assert.equal(verify(chainOf(3)).unanchoredEvents, 3);
});

// @req INV-07
test('each kind of damage is reported with its own message', () => {
  const links = chainOf(3);
  const broken = links.map(link => ({ ...link }));
  broken[1]!.prevHash = 'f'.repeat(64);
  assert.deepEqual(verify(broken).issues, [
    'Event 2: previous hash does not link to the chain',
    'Event 2: hash does not match its payload',
  ]);
  const edited = links.map(link => ({ ...link }));
  edited[2]!.payload = '{"event":"edited"}';
  assert.deepEqual(verify(edited).issues, ['Event 3: hash does not match its payload']);
  const anchoredElsewhere = verify(links, [anchorAt(links[1]!, { hash: links[0]!.hash })]);
  assert.deepEqual(anchoredElsewhere.issues, ['Event 2: hash differs from the signed anchor']);
  assert.equal(anchoredElsewhere.valid, false);
  assert.deepEqual(verify(links.slice(0, 2), [anchorAt(links[2]!)]).issues, [
    'Anchored event 3 is missing from the chain',
  ]);
  assert.deepEqual(verify(links, [anchorAt(links[1]!), anchorAt(links[1]!, { hash: links[2]!.hash })]).issues, [
    'Two signed anchors disagree at event 2',
    'Event 2: hash differs from the signed anchor',
  ]);
});

// @req INV-07
test('anchors of other workspaces are ignored, foreign keys are counted, bad ones are rejected', () => {
  const links = chainOf(2);
  const otherWorkspace = verify(links, [anchorAt(links[0]!, { workspace: 'x' })]);
  assert.equal(otherWorkspace.anchorsChecked, 0);
  assert.equal(otherWorkspace.valid, true);
  const foreign = signed({ seq: 1, hash: links[0]!.hash }, other.privateKey, other.publicKey);
  const unverifiable = verify(links, [foreign]);
  assert.deepEqual([unverifiable.anchorsUnverifiable, unverifiable.anchorsChecked, unverifiable.valid], [1, 0, true]);
  const badSignature = { ...anchorAt(links[0]!), signature: Buffer.alloc(64).toString('base64') };
  assert.deepEqual(verify(links, [badSignature]).issues, ['Anchor rejected: invalid signature']);
  assert.deepEqual(verify(links, [{ statement: '[', signature: '' }]).issues, [
    'Anchor rejected: unreadable statement',
  ]);
  assert.deepEqual(verify(links, [signed({ v: 3 as never })]).issues, ['Anchor rejected: unknown statement type']);
});

// @req INV-07
test('a segment check accepts its first link as given; a full check needs the genesis hash', () => {
  const tail = chainOf(4).slice(2);
  assert.equal(verify(tail, [], null).valid, true);
  assert.equal(verify(tail).valid, false);
  assert.equal(verify(tail, [], tail[0]!.prevHash).valid, true);
});

// @req INV-07
test('issues stop at fifty so a ruined chain cannot flood the report', () => {
  const ruined = chainOf(60).map(link => ({ ...link, payload: 'x' }));
  const report = verify(ruined);
  assert.equal(report.issues.length, 50);
  assert.equal(report.valid, false);
});

// @req INV-07
test('an anchor file keeps every signed line and reports unreadable or foreign lines by number', () => {
  const anchor = anchorAt(chainOf(1)[0]!);
  const text = [
    JSON.stringify(anchor),
    '',
    '  ',
    '{"statement":1,"signature":"x"}',
    '{"torn',
    JSON.stringify(anchor),
  ].join('\n');
  assert.deepEqual(parseAnchorFile(text), {
    anchors: [anchor, anchor],
    problems: ['Line 4: not an anchor', 'Line 5: unreadable'],
  });
  assert.deepEqual(parseAnchorFile('{"statement":"s"}').problems, ['Line 1: not an anchor']);
  assert.deepEqual(parseAnchorFile(''), { anchors: [], problems: [] });
});

// A stand-in pool: serves rows by the query's parameters and records the SQL it was given.
function fakePool(links: ChainLink[]) {
  const asked: { sql: string; params: unknown[] }[] = [];
  const rows = links.map(l => ({ seq: String(l.seq), prev_hash: l.prevHash, hash: l.hash, payload_text: l.payload }));
  const pool = {
    async query(sql: string, params: unknown[]) {
      asked.push({ sql, params });
      const [after, upTo, limit] = [Number(params[1]), Number(params[2]), Number(params[3])];
      return { rows: rows.filter(row => Number(row.seq) > after && Number(row.seq) <= upTo).slice(0, limit) };
    },
  };
  return { pool: pool as never, asked };
}

// @req INV-07
test('the chain is read in pages of a thousand, resuming after the last sequence of each page', async () => {
  const links = chainOf(2001);
  const { pool, asked } = fakePool(links);
  const seen: ChainLink[] = [];
  await readChain(pool, 'w', link => seen.push(link));
  assert.equal(seen.length, 2001);
  assert.deepEqual(seen[2000], links[2000]);
  assert.equal(typeof seen[0]!.seq, 'number');
  assert.deepEqual(
    asked.map(q => q.params),
    [
      ['w', 0, Number.MAX_SAFE_INTEGER, 1000],
      ['w', 1000, Number.MAX_SAFE_INTEGER, 1000],
      ['w', 2000, Number.MAX_SAFE_INTEGER, 1000],
    ],
  );
  const exact = fakePool(chainOf(1000));
  await readChain(exact.pool, 'w', () => undefined);
  assert.equal(exact.asked.length, 2, 'a full last page needs one more read to know it was the last');
  const resumed = fakePool(chainOf(5));
  const later: number[] = [];
  await readChain(resumed.pool, 'w', link => later.push(link.seq), 3);
  assert.deepEqual(later, [4, 5]);
});

let service: TestService;
before(async () => {
  service = await TestService.start();
});
after(() => service?.close());

// @req INV-07
test('the stored chain is read in order, verified, and its head and links are found by sequence', async () => {
  const workspace = `chain-${Date.now()}`;
  const actor = { id: 'service', workspace };
  const pool = service.c.store.pool;
  assert.equal(await chainHead(pool, workspace), undefined);
  for (const n of [1, 2, 3]) await service.c.store.event(actor, testEvent('test.chain'), { n });
  const links: ChainLink[] = [];
  await readChain(pool, workspace, link => links.push(link));
  assert.equal(links.length, 3);
  assert.deepEqual(
    links.map(l => l.seq),
    [...links.map(l => l.seq)].sort((a, b) => a - b),
  );
  assert.equal(links[0]!.prevHash, GENESIS);
  assert.deepEqual(await chainHead(pool, workspace), { seq: links[2]!.seq, hash: links[2]!.hash });
  assert.deepEqual(await chainLinkAt(pool, workspace, links[1]!.seq), { seq: links[1]!.seq, hash: links[1]!.hash });
  assert.equal(await chainLinkAt(pool, workspace, links[2]!.seq + 1), undefined);
  for (const odd of ['1', 1.5, null, undefined, Number.NaN])
    assert.equal(await chainLinkAt(pool, workspace, odd), undefined);
  const report = await verifyStoredChain(pool, workspace, [signed({ workspace, ...links[2]! })], publicKey);
  assert.equal(report.valid, true, report.issues.join('; '));
  assert.deepEqual([report.events, report.anchorsChecked, report.unanchoredEvents], [3, 1, 0]);
  assert.equal(report.workspace, workspace);
  const elsewhere = await verifyStoredChain(pool, `${workspace}-none`, [], publicKey);
  assert.deepEqual([elsewhere.events, elsewhere.head], [0, null]);
});

// @req INV-07
test('the chain rule in TypeScript is the rule pin_append_event writes: genesis first, then hash over previous and payload', async () => {
  const workspace = `rule-${Date.now()}`;
  const actor = { id: 'service', workspace };
  for (const n of [1, 2]) await service.c.store.event(actor, testEvent('test.rule'), { n });
  const links: ChainLink[] = [];
  await readChain(service.c.store.pool, workspace, link => links.push(link));
  assert.equal(links[0]!.prevHash, GENESIS_HASH);
  assert.ok(linkIntact(links[0]!, GENESIS_HASH));
  assert.ok(linkIntact(links[1]!, links[0]!.hash));
  for (const link of links) assert.equal(linkHash(link.prevHash, link.payload), link.hash);
  // A read can stop early, and an upper bound ends it at that sequence.
  const first: number[] = [];
  await readChain(service.c.store.pool, workspace, link => (first.push(link.seq), false));
  assert.deepEqual(first, [links[0]!.seq]);
  const bounded: number[] = [];
  await readChain(service.c.store.pool, workspace, link => bounded.push(link.seq), 0, links[0]!.seq);
  assert.deepEqual(bounded, [links[0]!.seq]);
});
