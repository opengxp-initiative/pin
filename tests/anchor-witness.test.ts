import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { generateKeyPairSync } from 'node:crypto';
import pg from 'pg';
import { TestService, testEvent } from './harness.ts';
import { TestWitness } from './witness-support.ts';
import { loadAnchorConfig } from '../apps/server/src/anchor-config.ts';
import { parseAnchorFile, readChain, sha256, type ChainLink } from '../apps/server/src/trail-chain.ts';
import { Checks } from '../scripts/iq-oq/checks.ts';
import { PinClient } from '../scripts/iq-oq/client.ts';
import { runIq } from '../scripts/iq-oq/iq.ts';
import { verifyDatabase, withWitnessLog } from '../scripts/verify-trail.ts';
import { verifyHeadLog } from '../scripts/witness-log.ts';

// FR-36: the anchor key lives in the witness (crates/pin-witness), which signs only extensions of what it signed.
let witness: TestWitness;
let service: TestService;
let owner: pg.Pool;
let dir: string;
let admin: string;
let employee: string;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pin-witness-test-'));
  witness = await TestWitness.start();
  Object.assign(process.env, {
    PIN_ANCHOR_WITNESS_URL: witness.url,
    PIN_ANCHOR_DIR: join(dir, 'export'),
    PIN_ANCHOR_INTERVAL_MS: '0',
    PIN_ANCHOR_KEY_PROBE_DIRS: join(dir, 'secrets'),
  });
  await mkdir(join(dir, 'secrets'));
  service = await TestService.start();
  owner = new pg.Pool({ connectionString: ownerUrl(), max: 2 });
  admin = await service.login('admin');
  employee = await service.login('employee');
  await service.enableTestModel(admin);
});

after(async () => {
  await owner.end();
  await service.close();
  await witness.stop();
  await rm(dir, { recursive: true, force: true });
  for (const name of [
    'PIN_ANCHOR_WITNESS_URL',
    'PIN_ANCHOR_DIR',
    'PIN_ANCHOR_INTERVAL_MS',
    'PIN_ANCHOR_KEY_PROBE_DIRS',
  ])
    delete process.env[name];
});

const signer = () => service.c.anchors.config!.signer;
const anchorNow = () =>
  service.request('POST', '/admin/trail/anchors', admin, {
    reason: 'Synthetic witness check',
    password: service.password,
  });

// @req FR-36 FR-04 INV-07
test('the witness signs the head, logs it, and verify-trail.ts verifies it from the export and the witness log', async () => {
  assert.equal(signer().mode, 'witness');
  const created = await anchorNow();
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.keyId, signer().keyId);
  const listed = (await service.request('GET', '/admin/trail/anchors', admin)).body;
  assert.equal(listed.signer, 'witness');
  const log = await witness.log();
  const checked = verifyHeadLog(log.text, signer().publicKey);
  assert.equal(checked.valid, true, checked.issues.join('; '));
  assert.ok(
    checked.anchors.some(a => a.signature === created.body.signature),
    'the witness logged what it signed',
  );
  const exported = await readFile(join(dir, 'export', 'anchors.jsonl'), 'utf8');
  const joined = withWitnessLog(log.text, parseAnchorFile(exported).anchors, signer().publicKey);
  assert.equal(joined.valid, true, joined.issues.join('; '));
  assert.equal((await verifyDatabase(owner, joined.anchors, signer().publicKey, 'demo')).valid, true);
  const key = join(dir, 'export', `anchor-key-${signer().keyId}.pub`);
  const cli = await verifyTrail([
    '--anchors',
    join(dir, 'export', 'anchors.jsonl'),
    '--public-key',
    key,
    '--witness-log',
    log.path,
    '--database',
    '--workspace',
    'demo',
  ]);
  assert.equal(cli.code, 0, cli.stdout);
  assert.equal(JSON.parse(cli.stdout).witnessLog.heads.demo.seq, JSON.parse(created.body.statement).seq);
  const fromLogAlone = await verifyTrail([
    '--anchors',
    log.path,
    '--public-key',
    key,
    '--database',
    '--workspace',
    'demo',
  ]);
  assert.equal(fromLogAlone.code, 0, fromLogAlone.stdout);
});

// @req FR-36 INV-07
test('a compromised app cannot get a rewritten history, a replay or a stale head signed', async () => {
  const scope = { workspace: 'witness-fork', tenant: 'demo-org' };
  for (let n = 0; n < 4; n++)
    await service.c.store.event({ id: 'witness-test', ...scope }, testEvent('test.append'), { n });
  const head = (await chain(scope.workspace)).at(-1)!;
  await service.c.anchors.anchorWorkspace(scope, 'on-demand');
  const entries = verifyHeadLog((await witness.log()).text, signer().publicKey).entries;

  // The app's own continuity check is bypassed: these go straight to the witness, as a compromised app could.
  const request = (h: { seq: number; hash: string }) => ({ ...scope, trigger: 'on-demand' as const, head: h });
  const links = await chain(scope.workspace);
  await assert.rejects(
    signer().anchor(request(head), async () => links),
    /\(replay\)/,
  );
  await assert.rejects(
    signer().anchor(request(links[1]), async () => links.slice(0, 2)),
    /\(stale\)/,
  );
  const rewritten = rewrite(links);
  await assert.rejects(
    signer().anchor(request(rewritten.at(-1)!), async () => rewritten),
    /\(fork\)/,
  );
  const detached = rewrite(links).slice(2);
  await assert.rejects(
    signer().anchor(request(detached.at(-1)!), async () => detached),
    /\((not-extending|fork)\)/,
  );
  const corrupted = links.map((l, i) => (i === 2 ? { ...l, payload: l.payload + ' ' } : l));
  await assert.rejects(
    signer().anchor(request(head), async () => corrupted),
    /\((replay|corrupt-segment)\)/,
  );
  const next = { ...links.at(-1)!, seq: head.seq + 1000, prevHash: head.hash, payload: '{"forged":true}' };
  next.hash = sha256(next.prevHash + '\n' + next.payload);
  await assert.rejects(
    signer().anchor(request(next), async () => [{ ...next, payload: next.payload + 'x' }]),
    /\(corrupt-segment\)/,
  );
  assert.equal(
    verifyHeadLog((await witness.log()).text, signer().publicKey).entries,
    entries,
    'nothing refused was logged',
  );
});

// @req FR-36 M2-6 FR-04
test('each evidence export signs its own committed export event; the witness never signs a head twice', async () => {
  const run = (
    await service.request('POST', '/runs', employee, {
      mode: 'documents',
      model: 'test',
      preset: 'completeness',
      input: 'Synthetic SOP',
    })
  ).body;
  const first = (await service.request('GET', `/runs/${run.id}/evidence`, employee)).body;
  const before = verifyHeadLog((await witness.log()).text, signer().publicKey).entries;
  const second = (await service.request('GET', `/runs/${run.id}/evidence`, employee)).body;
  const log = verifyHeadLog((await witness.log()).text, signer().publicKey);
  assert.equal(log.entries, before + 1, 'one signature per export');
  const heads = log.anchors.map(a => JSON.parse(a.statement)).map(s => `${s.workspace}:${s.seq}`);
  assert.equal(new Set(heads).size, heads.length, 'no head signed twice');
  assert.equal(second.attestation.event.prevHash, second.manifest.checkpoint.hash);
  assert.ok(second.attestation.event.seq > first.attestation.event.seq);
  assert.equal((await service.request('POST', '/evidence/verify', employee, { bundle: second })).body.valid, true);
});

// @req FR-36 FR-04 INV-08
test('IQ-WITNESS passes with the witness and fails when the app can read the key or signs itself', async () => {
  const origin = `http://127.0.0.1:${(service.app.server.address() as any).port}`;
  const iq = async () => {
    const checks = new Checks();
    await runIq(new PinClient(origin), admin, checks);
    return checks.list.find(c => c.id === 'IQ-WITNESS')!;
  };
  const healthy = await iq();
  assert.equal(healthy.status, 'pass', healthy.detail);
  assert.equal(healthy.observed!.keyId, signer().keyId);
  // The witness key copied into a path the app can read (a mis-mounted secret).
  await copyFile(witness.keyFile, join(dir, 'secrets', 'anchor_key'));
  try {
    const exposed = await iq();
    assert.equal(exposed.status, 'fail');
    assert.match(exposed.detail, /can read the witness private key at .*anchor_key/);
    const facts = JSON.stringify((await service.request('GET', '/admin/iq-oq/installation', admin)).body);
    assert.ok(
      !facts.includes(readFileSync(witness.keyFile, 'utf8').split('\n')[1]),
      'the key itself is never reported',
    );
  } finally {
    await rm(join(dir, 'secrets', 'anchor_key'));
  }
  // An unrelated Ed25519 key in the same place is not the witness key.
  const stranger = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
  await writeFile(join(dir, 'secrets', 'other'), stranger, { mode: 0o600 });
  assert.equal((await iq()).status, 'pass');
});

// @req FR-36 INV-08
test('the app refuses to start with an anchor key beside the witness, or a local signer without opt-in', async () => {
  const key = join(dir, 'secrets', 'other');
  const base = { PIN_ANCHOR_DIR: join(dir, 'export') };
  await assert.rejects(
    loadAnchorConfig({ ...base, PIN_ANCHOR_WITNESS_URL: witness.url, PIN_ANCHOR_KEY_FILE: key }),
    /holds no anchor key/,
  );
  await assert.rejects(
    loadAnchorConfig({
      ...base,
      PIN_ANCHOR_WITNESS_URL: witness.url,
      PIN_TSA_URL: 'https://tsa.example/',
      PIN_TSA_ALLOWED_HOSTS: 'tsa.example',
    }),
    /configure the TSA on the witness/,
  );
  await assert.rejects(loadAnchorConfig({ ...base, PIN_ANCHOR_KEY_FILE: key }), /tests and development only/);
  await assert.rejects(
    loadAnchorConfig({ ...base, PIN_ANCHOR_KEY_FILE: key, PIN_ANCHOR_LOCAL_SIGNER: '1', NODE_ENV: 'production' }),
    /refused when NODE_ENV=production/,
  );
  await assert.rejects(
    loadAnchorConfig({ ...base, PIN_ANCHOR_WITNESS_URL: 'http://127.0.0.1:1' }),
    /cannot be reached/,
  );
  await assert.rejects(
    loadAnchorConfig({ ...base, PIN_ANCHOR_WITNESS_URL: 'https://witness:3400' }),
    /http:\/\/host:port/,
  );
  const local = await loadAnchorConfig({ ...base, PIN_ANCHOR_KEY_FILE: key, PIN_ANCHOR_LOCAL_SIGNER: '1' });
  assert.equal(local!.signer.mode, 'local');
});

// @req FR-36 INV-08
test('compose and Helm mount the anchor key into the witness only, on a network only the app shares', async () => {
  const compose = await readFile('deploy/compose.yml', 'utf8');
  const service = (name: string) =>
    compose.match(new RegExp(`\\n  ${name}:\\n([\\s\\S]*?)(?=\\n  [a-z]+:\\n|\\nnetworks:)`))![1];
  for (const name of ['app', 'db', 'browser', 'migrate', 'demo']) {
    assert.doesNotMatch(service(name), /witness_key|anchor_key|PIN_ANCHOR_KEY_FILE/, name);
  }
  assert.match(service('app'), /PIN_ANCHOR_WITNESS_URL: http:\/\/witness:3400/);
  const witnessService = service('witness');
  assert.match(witnessService, /secrets:\n\s+- witness_key\n/);
  assert.match(witnessService, /networks: \[witness\]/);
  assert.match(witnessService, /read_only: true/);
  assert.doesNotMatch(witnessService, /DATABASE_URL|deepseek|content_kek|ports:/);
  assert.match(compose, /\n  witness:\n    internal: true\n/);
  const helmApp = await readFile('deploy/helm/pin/templates/app.yaml', 'utf8');
  assert.doesNotMatch(helmApp, /witness-key|witnessKey/);
  const helmWitness = await readFile('deploy/helm/pin/templates/witness.yaml', 'utf8');
  assert.match(helmWitness, /secretName: \{\{ \.Values\.secrets\.witnessKey \}\}/);
  assert.doesNotMatch(helmWitness, /DATABASE_URL|contentKek|deepseek/);
});

async function chain(workspace: string) {
  const links: ChainLink[] = [];
  await readChain(service.c.store.pool, workspace, link => links.push(link));
  return links;
}

/** What a DBA can produce: a different first event and every later hash recomputed. */
function rewrite(links: ChainLink[]) {
  let prev = '0'.repeat(64);
  return links.map((link, index) => {
    const payload = index === 0 ? link.payload.replace('"n":0', '"n":99') : link.payload;
    const hash = sha256(prev + '\n' + payload);
    const out = { ...link, prevHash: prev, hash, payload };
    prev = hash;
    return out;
  });
}

async function verifyTrail(args: string[]) {
  try {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--import', 'tsx', 'scripts/verify-trail.ts', ...args],
      {
        env: { ...process.env, PIN_VERIFY_DATABASE_URL: ownerUrl() },
      },
    );
    return { code: 0, stdout };
  } catch (error: any) {
    return { code: error.code as number, stdout: error.stdout as string };
  }
}

function ownerUrl() {
  const line = readFileSync(process.env.PIN_TEST_ENV_FILE ?? 'secrets/deploy.env', 'utf8')
    .split('\n')
    .find(l => l.startsWith('PIN_DB_PASSWORD='))!;
  const url = new URL(process.env.DATABASE_URL!);
  url.username = 'pin';
  url.password = line.slice('PIN_DB_PASSWORD='.length);
  return url.toString();
}
