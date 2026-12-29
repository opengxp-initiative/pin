import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import pg from 'pg';
import { TestService, testEvent } from './harness.ts';
import { FakeTsa } from './tsa-fake.ts';
import { demoScope } from '../apps/server/src/store.ts';
import { ChainVerifier, parseAnchorFile, publicKeyFromPem, sha256 } from '../apps/server/src/trail-chain.ts';
import { timestamp, tokenCovers, tsaConfig } from '../apps/server/src/tsa.ts';
import { loadAnchorConfig, type LocalAnchorSigner } from '../apps/server/src/anchor-config.ts';
import { verifyDatabase, verifyEvidenceBundle } from '../scripts/verify-trail.ts';
import { jsonDigest } from '../apps/server/src/manifest-digest.ts';

const tsa = new FakeTsa();
let service: TestService;
let owner: pg.Pool;
let dir: string;
let admin: string;
let employee: string;
let reviewer: string;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pin-anchors-'));
  const { privateKey } = generateKeyPairSync('ed25519');
  await writeFile(join(dir, 'anchor-key.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  Object.assign(process.env, {
    // The in-process signer (tests and development only); tests/anchor-witness.test.ts runs the real witness.
    PIN_ANCHOR_KEY_FILE: join(dir, 'anchor-key.pem'),
    PIN_ANCHOR_LOCAL_SIGNER: '1',
    PIN_ANCHOR_DIR: join(dir, 'export'),
    PIN_ANCHOR_INTERVAL_MS: '0',
    PIN_TSA_URL: await tsa.start(),
    PIN_TSA_ALLOWED_HOSTS: '127.0.0.1',
  });
  service = await TestService.start();
  owner = new pg.Pool({ connectionString: ownerUrl(), max: 2 });
  [admin, employee, reviewer] = [
    await service.login('admin'),
    await service.login('employee'),
    await service.login('reviewer'),
  ];
  await service.enableTestModel(admin);
});

after(async () => {
  await owner.end();
  await service.close();
  await tsa.stop();
  await rm(dir, { recursive: true, force: true });
});

const confirm = { reason: 'Synthetic anchoring check', password: () => service.password };
const anchorNow = (token: string, password = service.password) =>
  service.request('POST', '/admin/trail/anchors', token, { reason: confirm.reason, password });
const anchorFile = async () => parseAnchorFile(await readFile(join(dir, 'export', 'anchors.jsonl'), 'utf8')).anchors;
const publicKey = () => service.c.anchors.config!.signer.publicKey;

// @req FR-04
test('on-demand anchoring needs an administrator, a reason and fresh authentication, and is timestamped', async () => {
  assert.equal((await anchorNow(employee)).status, 403);
  assert.notEqual((await anchorNow(admin, 'wrong-password-here')).status, 200);
  const created = await anchorNow(admin);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.trigger, 'on-demand');
  assert.ok(created.body.tsa.token, 'fake TSA token stored');
  assert.ok(tokenCovers(created.body.statement, created.body.tsa.token));
  assert.equal((await anchorNow(admin)).status, 429, 'on-demand anchoring is rate-bounded');
  const listed = (await service.request('GET', '/admin/trail/anchors', admin)).body;
  assert.equal(listed.configured, true);
  assert.match(listed.publicKey, /BEGIN PUBLIC KEY/);
  assert.equal(listed.anchors[0].signature, created.body.signature);
  assert.equal((await service.request('GET', '/admin/trail/anchors', employee)).status, 403);
  const exported = await anchorFile();
  assert.ok(
    exported.some(a => a.signature === created.body.signature),
    'anchor exported outside the database',
  );
  const verified = (await service.request('GET', '/admin/trail/verify', admin)).body;
  assert.equal(verified.valid, true, JSON.stringify(verified.issues));
  assert.ok(verified.anchorsChecked >= 1);
  assert.equal((await service.request('GET', '/admin/trail/verify', employee)).status, 403);
});

// @req FR-04 INV-07
test('an anchor the signer returns is kept only when it verifies and signs the requested head', async () => {
  const { store, anchors } = service.c;
  const signer = anchors.config!.signer;
  const sign = signer.anchor.bind(signer);
  const earlier = (await anchorFile()).at(-1)!;
  await store.event({ id: 'admin', workspace: 'demo' }, 'trail.anchor-requested', { reason: 'Synthetic head' });
  const replies = [
    // A replayed anchor of an older head, and a statement whose signature does not verify.
    async () => earlier,
    async (...args: Parameters<typeof sign>) => ({ ...(await sign(...args)), signature: earlier.signature }),
  ];
  try {
    for (const reply of replies) {
      signer.anchor = reply as typeof signer.anchor;
      await assert.rejects(anchors.anchorWorkspace(demoScope, 'scheduled'), /does not sign/);
    }
  } finally {
    signer.anchor = sign;
  }
  assert.equal((await anchorFile()).length, 1, 'nothing unverified reaches the append-only export');
  assert.ok(await anchors.anchorWorkspace(demoScope, 'scheduled'));
  assert.equal((await anchors.verify('demo')).valid, true);
});

// @req INV-07 M0-2 FR-04
test('the Trail refuses UPDATE for the owner too, and anchors are append-only', async () => {
  await assert.rejects(owner.query(`UPDATE events SET type='tamper'`), /events cannot be updated/);
  await assert.rejects(owner.query(`UPDATE trail_anchors SET hash='x'`), /cannot be updated/);
  await assert.rejects(owner.query('DELETE FROM trail_anchors'), /cannot be deleted/);
  await assert.rejects(service.c.store.pool.query(`UPDATE trail_anchors SET hash='x'`), /permission denied/);
});

// @req FR-04 M2-6 INV-07
test('evidence carries a signed checkpoint that verifies offline; a DBA rewrite with recomputed hashes is detected', async () => {
  const run = (
    await service.request('POST', '/runs', employee, {
      mode: 'documents',
      model: 'test',
      preset: 'completeness',
      input: 'Synthetic SOP checklist',
    })
  ).body;
  const bundle = (await service.request('GET', `/runs/${run.id}/evidence`, employee)).body;
  assert.ok(bundle.attestation, 'bundle carries a signed attestation of its export event');
  const served = (await service.request('POST', '/evidence/verify', employee, { bundle })).body;
  assert.equal(served.valid, true, JSON.stringify(served.issues));
  assert.equal(served.anchorCheck.bundleAnchored, true);
  const offline = verifyEvidenceBundle(bundle, await anchorFile(), publicKey());
  assert.equal(offline.valid, true, JSON.stringify(offline.issues));
  assert.equal(offline.manifestAuthenticated, true);
  assert.equal((await verifyDatabase(owner, await anchorFile(), publicKey())).valid, true);
  await denyForgedBundles(bundle);

  await rewriteAsOwner('demo');
  const chain = await storedChain('demo');
  assert.equal(chain.valid, true, 'the rewritten chain is self-consistent without anchors');
  const served2 = (await service.request('GET', '/admin/trail/verify', admin)).body;
  assert.equal(served2.valid, false);
  assert.ok(served2.issues.some((i: string) => /differs from the signed anchor/.test(i)));
  assert.equal((await service.request('POST', '/evidence/verify', employee, { bundle })).body.valid, false);
  const independent = await verifyDatabase(owner, await anchorFile(), publicKey(), 'demo');
  assert.equal(independent.valid, false);
  await assert.rejects(service.c.anchors.anchorWorkspace(demoScope, 'scheduled'), /no longer extends/);
  assert.equal((await cli(['--database', '--workspace', 'demo'])).code, 1);
});

// @req M0-3 INV-07
test('two workspaces append in parallel; each chain is still serial and verifies', async () => {
  const holder = await service.c.store.pool.connect();
  const other = await service.c.store.pool.connect();
  let committed = false;
  try {
    await holder.query('BEGIN');
    await service.c.store.event(
      { id: 'lock-test', workspace: 'lock-a' },
      testEvent('test.append'),
      { n: 0 },
      undefined,
      holder,
    );
    // Generous: under a loaded shared Postgres a first statement can take seconds without any lock wait.
    await other.query(`SET lock_timeout = '10s'`);
    // A different chain is not blocked by the open append (the old global lock would time out here).
    await service.c.store.event(
      { id: 'lock-test', workspace: 'lock-b' },
      testEvent('test.append'),
      { n: 0 },
      undefined,
      other,
    );
    await other.query(`SET lock_timeout = '300ms'`);
    await assert.rejects(
      service.c.store.event(
        { id: 'lock-test', workspace: 'lock-a' },
        testEvent('test.append'),
        { n: 1 },
        undefined,
        other,
      ),
      /lock timeout/,
    );
    await holder.query('COMMIT');
    committed = true;
  } finally {
    // A failed assertion must not hand an open transaction (and the chain lock) back to the pool:
    // every later append to lock-a would wait forever and hang the file.
    if (!committed) await holder.query('ROLLBACK').catch(() => undefined);
    await other.query('RESET lock_timeout').catch(() => undefined);
    holder.release();
    other.release();
  }
  await Promise.all(
    Array.from({ length: 40 }, (_, n) =>
      service.c.store.event({ id: 'lock-test', workspace: n % 2 ? 'lock-a' : 'lock-b' }, testEvent('test.append'), {
        n,
      }),
    ),
  );
  for (const workspace of ['lock-a', 'lock-b']) {
    const report = await storedChain(workspace);
    assert.equal(report.valid, true, JSON.stringify(report.issues));
    assert.equal(report.events, 21);
  }
});

// @req INV-12 M4-6 FR-04
test('TSA egress is allowlisted, refusals are recorded, and misconfiguration stops startup', async () => {
  assert.throws(
    () => tsaConfig({ PIN_TSA_URL: 'https://tsa.example/', PIN_TSA_ALLOWED_HOSTS: 'other.example' }),
    /not listed/,
  );
  assert.throws(() => tsaConfig({ PIN_TSA_URL: 'http://tsa.example/', PIN_TSA_ALLOWED_HOSTS: 'tsa.example' }), /https/);
  await assert.rejects(
    loadAnchorConfig({ PIN_TSA_URL: process.env.PIN_TSA_URL, PIN_TSA_ALLOWED_HOSTS: '127.0.0.1' }),
    /needs PIN_ANCHOR_KEY_FILE/,
  );
  const local = { PIN_ANCHOR_LOCAL_SIGNER: '1' };
  await assert.rejects(
    loadAnchorConfig({ ...local, PIN_ANCHOR_KEY_FILE: join(dir, 'anchor-key.pem') }),
    /PIN_ANCHOR_DIR/,
  );
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  await writeFile(join(dir, 'rsa.pem'), rsa, { mode: 0o600 });
  await assert.rejects(
    loadAnchorConfig({ ...local, PIN_ANCHOR_KEY_FILE: join(dir, 'rsa.pem'), PIN_ANCHOR_DIR: dir }),
    /Ed25519/,
  );
  tsa.status = 2;
  try {
    const refused = await timestamp((service.c.anchors.config!.signer as LocalAnchorSigner).tsa!, 'statement');
    assert.match(refused.error!, /refused/);
    assert.equal(refused.token, undefined);
  } finally {
    tsa.status = 0;
  }
});

async function denyForgedBundles(bundle: any) {
  const key = publicKey();
  const forged = structuredClone(bundle);
  forged.attestation.anchor.signature = Buffer.alloc(64).toString('base64');
  assert.equal(verifyEvidenceBundle(forged, await anchorFile(), key).valid, false);
  // Someone who can edit the bundle can recompute the manifest digest, but not the signed export event naming it.
  const rewritten = structuredClone(bundle);
  rewritten.manifest.run.status = 'edited';
  rewritten.manifestDigest = jsonDigest(rewritten.manifest);
  const caught = verifyEvidenceBundle(rewritten, await anchorFile(), key);
  assert.equal(caught.valid, false);
  assert.ok(caught.issues.includes('Attestation event does not name this manifest'), caught.issues.join());
  const stranger = generateKeyPairSync('ed25519').publicKey;
  assert.match(verifyEvidenceBundle(bundle, await anchorFile(), stranger).issues.join(), /unknown key/);
  const anchorPath = join(dir, 'bundle.json');
  await writeFile(anchorPath, JSON.stringify(bundle));
  assert.equal((await cli(['--bundle', anchorPath])).code, 0);
}

/** What a database owner can do: switch the guard off, rewrite history and recompute every later hash. */
async function rewriteAsOwner(workspace: string) {
  const rows = (await owner.query('SELECT seq,payload_text FROM events WHERE workspace=$1 ORDER BY seq', [workspace]))
    .rows;
  const first = JSON.parse(rows[0].payload_text);
  rows[0].payload_text = JSON.stringify({ ...first, data: { ...first.data, rewritten: true } });
  const client = await owner.connect();
  try {
    await client.query('BEGIN');
    await client.query('ALTER TABLE events DISABLE TRIGGER pin_events_no_update');
    let previous = '0'.repeat(64);
    for (const row of rows) {
      const hash = sha256(previous + '\n' + row.payload_text);
      await client.query('UPDATE events SET payload_text=$1,prev_hash=$2,hash=$3 WHERE seq=$4', [
        row.payload_text,
        previous,
        hash,
        row.seq,
      ]);
      previous = hash;
    }
    await client.query('ALTER TABLE events ENABLE TRIGGER pin_events_no_update');
    await client.query('COMMIT');
  } finally {
    client.release();
  }
}

async function storedChain(workspace: string) {
  const verifier = new ChainVerifier(workspace, [], publicKey());
  const rows = (
    await owner.query('SELECT seq,prev_hash,hash,payload_text FROM events WHERE workspace=$1 ORDER BY seq', [workspace])
  ).rows;
  for (const r of rows)
    verifier.add({ seq: Number(r.seq), prevHash: r.prev_hash, hash: r.hash, payload: r.payload_text });
  return verifier.report();
}

async function cli(args: string[]) {
  const key = join(dir, 'export', `anchor-key-${service.c.anchors.config!.signer.keyId}.pub`);
  const base = ['--import', 'tsx', 'scripts/verify-trail.ts', '--anchors', join(dir, 'export', 'anchors.jsonl')];
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [...base, '--public-key', key, ...args], {
      env: { ...process.env, PIN_VERIFY_DATABASE_URL: ownerUrl() },
    });
    return { code: 0, stdout };
  } catch (error: any) {
    return { code: error.code as number, stdout: error.stdout as string };
  }
}

function ownerUrl() {
  const file = process.env.PIN_TEST_ENV_FILE ?? 'secrets/deploy.env';
  const line = readFileSync(file, 'utf8')
    .split('\n')
    .find(l => l.startsWith('PIN_DB_PASSWORD='))!;
  const url = new URL(process.env.DATABASE_URL!);
  url.username = 'pin';
  url.password = line.slice('PIN_DB_PASSWORD='.length);
  return url.toString();
}
