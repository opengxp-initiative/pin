import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { TestService, testEvent } from './harness.ts';
import { TestWitness } from './witness-support.ts';
import { demoScope } from '../apps/server/src/store.ts';
import { modelDispatch } from '../apps/server/src/model-dispatch.ts';
import { baseRoute } from '@pin/runtime-pi/testing';
import { parseAnchorFile, publicKeyFromPem } from '../apps/server/src/trail-chain.ts';
import { qualify } from '../scripts/qualify-installation.ts';
import { verifyIqOqBundle } from '../scripts/iq-oq/verify.ts';

// The customer IQ/OQ runner against a disposable service: synthetic data, the test route only, anchoring on.
let service: TestService;
let dir: string;
let origin: string;
let admin: string;
let employee: string;
let first: Awaited<ReturnType<typeof qualify>>;
let witness: TestWitness;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pin-iqoq-'));
  // A healthy installation signs through the anchor witness; the app holds no anchor key.
  witness = await TestWitness.start();
  Object.assign(process.env, {
    PIN_ANCHOR_WITNESS_URL: witness.url,
    PIN_ANCHOR_KEY_PROBE_DIRS: dir,
    PIN_ANCHOR_DIR: join(dir, 'anchors'),
    PIN_ANCHOR_INTERVAL_MS: '0',
  });
  service = await TestService.start();
  const address = service.app.server.address();
  origin = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  admin = await service.login('admin');
  employee = await service.login('employee');
  const keyFile = join(dir, 'ink-key.pem');
  await writeFile(keyFile, generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }), {
    mode: 0o600,
  });
  service.c.config.inkSigningKeyFile = keyFile;
  first = await qualify({
    origin,
    username: 'admin',
    password: service.password,
    out: join(dir, 'out'),
    anchorPublicKeyPem: service.c.anchors.config!.signer.publicPem,
    ink: { keyFile },
  });
});

after(async () => {
  await service.close();
  await witness.stop();
  await rm(dir, { recursive: true, force: true });
  for (const name of [
    'PIN_ANCHOR_WITNESS_URL',
    'PIN_ANCHOR_KEY_PROBE_DIRS',
    'PIN_ANCHOR_DIR',
    'PIN_ANCHOR_INTERVAL_MS',
  ])
    delete process.env[name];
});

const failing = (bundle: any) => bundle.manifest.report.checks.filter((c: any) => !['pass', 'info'].includes(c.status));
const confirm = (extra: Record<string, unknown> = {}) => ({ reason: 'Synthetic IQ/OQ test', ...extra });

// @req FR-28 INV-07 FR-04
test('IQ/OQ passes on a healthy installation and is recorded in the Trail with a signed anchor', async () => {
  const m = first.bundle.manifest;
  assert.deepEqual(failing(first.bundle), [], JSON.stringify(failing(first.bundle), null, 2));
  assert.equal(m.verdict, 'pass');
  const ids = m.report.checks.map((c: any) => c.id);
  for (const id of [
    'IQ-MIGRATIONS',
    'IQ-SECRETS',
    'IQ-ANCHOR',
    'IQ-WITNESS',
    'OQ-CHAT',
    'OQ-GATE',
    'OQ-EVIDENCE',
    'OQ-PII',
    'OQ-WEBHOOK',
  ])
    assert.ok(ids.includes(id), id);
  assert.equal(first.verification.valid, true, first.verification.issues.join('; '));
  const trail = (await service.request('GET', '/trail', admin)).body as any[];
  const recorded = trail.find(e => e.type === 'iq-oq.recorded' && e.data.reportId === m.id);
  assert.equal(recorded.data.resultDigest, m.resultDigest);
  assert.equal(recorded.hash, m.checkpoint.hash);
  const exported = parseAnchorFile(await readFile(join(dir, 'anchors', 'anchors.jsonl'), 'utf8')).anchors;
  const key = publicKeyFromPem(service.c.anchors.config!.signer.publicPem);
  const bundle = JSON.parse(await readFile(first.files.json, 'utf8'));
  assert.equal(verifyIqOqBundle(bundle, key, exported).valid, true);
  // The witness's own head log is an anchor export too, kept where the app cannot write.
  const logged = parseAnchorFile((await witness.log()).text).anchors;
  assert.equal(verifyIqOqBundle(bundle, key, logged).valid, true);
  const iqWitness = m.report.checks.find((c: any) => c.id === 'IQ-WITNESS');
  assert.equal(iqWitness.status, 'pass', iqWitness.detail);
  assert.equal(iqWitness.observed.keyId, service.c.anchors.config!.signer.keyId);
});

// @req FR-28 FR-06 INV-16
test('the report is written as JSON, HTML and PDF with pass/fail per check, requirement IDs and the signature', async () => {
  const html = await readFile(first.files.html, 'utf8');
  for (const text of [
    'Pin IQ/OQ report',
    'Printed name',
    'Pin Administrator',
    'OQ-GATE',
    'INV-04',
    'PASS',
    'iq-oq.recorded',
  ])
    assert.ok(html.includes(text), text);
  assert.ok(html.includes('Performance qualification (PQ)'), 'states what remains the customer’s');
  assert.equal((await readFile(first.files.pdf)).subarray(0, 5).toString(), '%PDF-');
  const listed = (await service.request('GET', '/admin/iq-oq/reports', admin)).body;
  assert.ok(listed.some((r: any) => r.id === first.bundle.manifest.id && r.verdict === 'pass'));
});

// @req FR-28 M3-3
test('the OQ leaves the working workspace clean and closes its own workspace', async () => {
  const m = first.bundle.manifest;
  assert.match(m.report.qualificationWorkspace, /^iqoq-\d{8}t\d{6}-[0-9a-f]{4}$/);
  assert.ok(m.corroboration.eventTypes['gate.approved'] >= 1, 'server saw the gate in the qualification Trail');
  assert.equal(m.corroboration.chainVerified, true);
  const demoRuns = (await service.c.store.list('run', demoScope)).length;
  assert.equal(demoRuns, 0, 'no run was created in the working workspace');
  const login = await service.request('POST', '/auth/login', undefined, {
    username: `${m.report.qualificationWorkspace}-admin`,
    password: 'x'.repeat(30),
  });
  assert.equal(login.status, 401);
  const users = await service.c.store.list('user', await service.c.store.requireScope(m.report.qualificationWorkspace));
  assert.ok(users.length === 3 && users.every(u => u.active === false));
});

// @req FR-28
test('re-running produces a new dated report and a new workspace', async () => {
  const second = await qualify({ origin, username: 'admin', password: service.password, out: join(dir, 'out') });
  assert.notEqual(second.bundle.manifest.id, first.bundle.manifest.id);
  assert.notEqual(
    second.bundle.manifest.report.qualificationWorkspace,
    first.bundle.manifest.report.qualificationWorkspace,
  );
  assert.notEqual(second.files.json, first.files.json);
  assert.equal(second.bundle.manifest.verdict, 'pass');
});

// @req FR-28 INV-01 INV-08 M5-1
test('only an administrator with a reason and fresh authentication records, and facts carry no secret', async () => {
  assert.equal((await service.request('GET', '/admin/iq-oq/installation', employee)).status, 403);
  const report = first.bundle.manifest.report;
  assert.equal(
    (await service.request('POST', '/admin/iq-oq/reports', employee, confirm({ report, password: service.password })))
      .status,
    403,
  );
  assert.equal((await service.request('POST', '/admin/iq-oq/reports', admin, confirm({ report }))).status, 400);
  const wrong = await service.request(
    'POST',
    '/admin/iq-oq/reports',
    admin,
    confirm({ report, password: 'wrong-password-x' }),
  );
  assert.equal(wrong.status, 401);
  const forged = { ...report, checks: [{ ...report.checks[0], status: 'excellent' }] };
  assert.equal(
    (
      await service.request(
        'POST',
        '/admin/iq-oq/reports',
        admin,
        confirm({ report: forged, password: service.password }),
      )
    ).status,
    400,
  );
  const facts = JSON.stringify((await service.request('GET', '/admin/iq-oq/installation', admin)).body);
  const env = readFileSync(process.env.PIN_TEST_ENV_FILE ?? 'secrets/deploy.env', 'utf8');
  for (const line of env.trim().split('\n'))
    assert.ok(!facts.includes(line.slice(line.indexOf('=') + 1)), 'no env secret');
  assert.ok(!facts.includes(service.password));
  assert.ok(!facts.includes(readFileSync(witness.keyFile, 'utf8').split('\n')[1]));
});

// @req FR-28 INV-01 M2-4
test('a qualification workspace is closed only by its own parent workspace, once', async () => {
  const betaPassword = randomBytes(12).toString('hex');
  await service.request('POST', '/workspaces', admin, {
    id: 'beta',
    name: 'Beta',
    adminId: 'beta-admin',
    adminName: 'Beta Administrator',
    adminPassword: betaPassword,
    reason: 'Isolated workspace for the IQ/OQ test',
    password: service.password,
  });
  const beta = await service.login('beta-admin', betaPassword);
  const passwords = { admin: 'a'.repeat(24), requester: 'r'.repeat(24), reviewer: 'v'.repeat(24) };
  assert.equal(
    (
      await service.request(
        'POST',
        '/admin/iq-oq/workspaces',
        employee,
        confirm({ passwords, password: service.password }),
      )
    ).status,
    403,
  );
  const short = { ...passwords, admin: 'short' };
  assert.equal(
    (
      await service.request(
        'POST',
        '/admin/iq-oq/workspaces',
        admin,
        confirm({ passwords: short, password: service.password }),
      )
    ).status,
    400,
  );
  const created = await service.request(
    'POST',
    '/admin/iq-oq/workspaces',
    admin,
    confirm({ passwords, password: service.password }),
  );
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const scope = { ...demoScope, workspace: created.body.workspace };
  assert.deepEqual((await service.c.store.list('model', scope)).map(item => item.route).sort(), [
    'oq-screening',
    'test',
  ]);
  assert.deepEqual((await service.c.auth.workspacePolicy(scope)).models, ['oq-screening']);
  const fixture = (await service.c.store.list('model-revision', scope)).find(r => r.route === 'oq-screening');
  assert.equal(fixture?.endpoint, 'https://screening.invalid/v1');
  assert.equal(fixture?.credentialRef, null);
  // Even an existing route supplied independently of the seed must fail before any ticket or network access.
  for (const location of ['company-private', 'hosted'] as const) {
    await assert.rejects(
      modelDispatch(
        service.c,
        { ...scope, id: created.body.users.admin },
        { ...baseRoute, location },
        { runId: 'refused', outputCap: 1, authorize: async () => {} },
      ),
      /IQ\/OQ requires the synthetic test route/,
    );
  }
  const path = `/admin/iq-oq/workspaces/${created.body.workspace}/close`;
  assert.equal((await service.request('POST', path, beta, confirm({ password: betaPassword }))).status, 404);
  assert.equal(
    (
      await service.request(
        'POST',
        '/admin/iq-oq/workspaces/demo/close',
        admin,
        confirm({ password: service.password }),
      )
    ).status,
    404,
  );
  assert.equal((await service.request('POST', path, admin, confirm({ password: service.password }))).status, 200);
  assert.equal((await service.request('POST', path, admin, confirm({ password: service.password }))).status, 409);
  const reports = (await service.request('GET', '/admin/iq-oq/reports', beta)).body;
  assert.deepEqual(reports, [], 'reports stay inside their workspace');
  const read = await service.request('GET', `/admin/iq-oq/reports/${first.bundle.manifest.id}`, beta);
  assert.equal(read.status, 404);
});

// @req FR-28 INV-07 M2-6
test('a recorded report cannot be changed, and offline verification catches an edited bundle', async () => {
  const owner = new pg.Pool({ connectionString: ownerUrl(), max: 1 });
  try {
    await assert.rejects(
      owner.query(`UPDATE records SET data = data || '{"verdict":"fail"}' WHERE kind='iq-oq-report' AND id=$1`, [
        first.bundle.manifest.id,
      ]),
      /protected/,
    );
  } finally {
    await owner.end();
  }
  const key = publicKeyFromPem(service.c.anchors.config!.signer.publicPem);
  const edited = structuredClone(first.bundle);
  edited.manifest.report.checks[0].status = 'pass';
  edited.manifest.report.checks[0].detail = 'edited';
  assert.deepEqual(verifyIqOqBundle(edited, key).issues.slice(0, 2), [
    'Manifest digest does not match the manifest',
    'Result digest does not match the report',
  ]);
  const other = generateKeyPairSync('ed25519').publicKey;
  assert.match(verifyIqOqBundle(first.bundle, other).issues.join(), /anchor rejected/i);
});

// @req FR-28 FR-36 INV-07
test('the witness signs only committed heads; a report whose signing failed is kept and signed on retry', async () => {
  const signer = service.c.anchors.config!.signer;
  const original = signer.anchor.bind(signer);
  const probe = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  const committed: boolean[] = [];
  let down = true;
  signer.anchor = async (request, segment) => {
    // Another connection sees only committed rows: the head must already be there.
    const seen = await probe.query('SELECT 1 FROM events WHERE workspace=$1 AND seq=$2 AND hash=$3', [
      request.workspace,
      request.head.seq,
      request.head.hash,
    ]);
    committed.push(seen.rowCount === 1);
    if (down) throw Object.assign(new Error('witness unavailable'), { statusCode: 502 });
    return original(request, segment);
  };
  try {
    const report = first.bundle.manifest.report;
    const recorded = await service.request(
      'POST',
      '/admin/iq-oq/reports',
      admin,
      confirm({ report, password: service.password }),
    );
    assert.equal(recorded.status, 200, JSON.stringify(recorded.body));
    assert.equal(recorded.body.attestation, null);
    assert.match(recorded.body.attestationFailed, /witness unavailable/);
    assert.deepEqual(committed, [true], 'the witness was asked about a committed head only');
    const id = recorded.body.manifest.id;
    assert.equal((await service.request('GET', `/admin/iq-oq/reports/${id}`, admin)).body.attestation, null);
    down = false;
    // Meanwhile a scheduled anchor moves the witness past the recording event; the retry still succeeds.
    await service.c.store.event({ id: 'iq-oq-test', workspace: 'demo' }, testEvent('test.append'), {});
    assert.ok(await service.c.anchors.anchorWorkspace(demoScope, 'scheduled'));
    const path = `/admin/iq-oq/reports/${id}/attest`;
    const retried = await service.request('POST', path, admin, confirm({ password: service.password }));
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    const key = publicKeyFromPem(signer.publicPem);
    const verdict = verifyIqOqBundle(retried.body, key);
    assert.equal(verdict.valid, true, verdict.issues.join('; '));
    assert.equal(JSON.parse(retried.body.attestation.event.payload).type, 'iq-oq.attested');
    assert.ok(committed.every(Boolean));
    const again = await service.request('POST', path, admin, confirm({ password: service.password }));
    assert.equal(again.body.attestation.anchor.signature, retried.body.attestation.anchor.signature, 'signed once');
    const read = (await service.request('GET', `/admin/iq-oq/reports/${id}`, admin)).body;
    assert.equal(read.attestation.anchor.signature, retried.body.attestation.anchor.signature);
  } finally {
    signer.anchor = original;
    await probe.end();
  }
});

// @req FR-28 INV-01 M5-1
test('a quality-area holder gets a qualification workspace without full administration; a full admin promotes', async () => {
  const lead = `qa-lead-${randomBytes(3).toString('hex')}`;
  const leadPassword = randomBytes(16).toString('hex');
  const human = service.c.auth.newHuman(
    { id: lead, name: 'QA lead', role: 'employee', password: leadPassword },
    demoScope,
  );
  await service.c.store.put('user', { ...human, adminAreas: ['quality'] }, demoScope);
  const qa = await service.login(lead, leadPassword);
  const passwords = { admin: 'a'.repeat(24), requester: 'r'.repeat(24), reviewer: 'v'.repeat(24) };
  const created = await service.request(
    'POST',
    '/admin/iq-oq/workspaces',
    qa,
    confirm({ passwords, password: leadPassword }),
  );
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const { workspace, users } = created.body;
  assert.deepEqual(created.body.areas, ['quality']);
  assert.deepEqual(created.body.withheld, ['models', 'budgets', 'integrations', 'privacy']);
  const qualificationAdmin = await service.login(users.admin, passwords.admin);
  const me = (await service.request('GET', '/me', qualificationAdmin)).body.actor;
  assert.equal(me.role, 'employee', 'never a full administrator');
  assert.deepEqual(me.adminAreas, ['quality']);
  // What the area allows works; what full administration or a withheld area would allow is refused.
  assert.equal((await service.request('GET', '/admin/iq-oq/reports', qualificationAdmin)).status, 200);
  assert.equal((await service.request('GET', '/admin/trail/verify', qualificationAdmin)).status, 200);
  const as = (method: string, path: string, body: Record<string, unknown> = {}) =>
    service.request(method, path, qualificationAdmin, confirm({ ...body, password: passwords.admin }));
  assert.equal((await as('PUT', `/admin/people/${users.requester}/admin-areas`, { areas: ['people'] })).status, 403);
  assert.equal((await as('POST', '/admin/members', { username: lead, role: 'admin' })).status, 403);
  assert.equal((await as('PUT', `/admin/budgets/user/${users.requester}`, { capUsd: 100 })).status, 403);
  assert.equal((await as('POST', '/webhooks', { destination: 'fixture', events: ['run.completed'] })).status, 403);
  // The grant is in the qualification workspace's Trail, by the system, with the basis and the reason.
  const events = await service.c.store.events(workspace);
  const grant = events.find(e => e.type === 'user.admin-areas-changed');
  assert.equal(grant?.actorId, 'bootstrap');
  assert.deepEqual(grant.data.areas, ['quality']);
  assert.equal(grant.data.grantedFor, lead);
  assert.equal(grant.data.reason, 'Synthetic IQ/OQ test');
  assert.match(grant.data.basis, /Least privilege/);
  // Only a full administrator of the parent workspace can make it a full administrator.
  const promote = `/admin/iq-oq/workspaces/${workspace}/full-admin`;
  assert.equal((await service.request('POST', promote, qa, confirm({ password: leadPassword }))).status, 403);
  const promoted = await service.request('POST', promote, admin, confirm({ password: service.password }));
  assert.equal(promoted.status, 200, JSON.stringify(promoted.body));
  assert.equal((await service.request('GET', '/me', qualificationAdmin)).body.actor.role, 'admin');
  const close = `/admin/iq-oq/workspaces/${workspace}/close`;
  assert.equal((await service.request('POST', close, qa, confirm({ password: leadPassword }))).status, 200);
});

function ownerUrl() {
  const line = readFileSync(process.env.PIN_TEST_ENV_FILE ?? 'secrets/deploy.env', 'utf8')
    .split('\n')
    .find(l => l.startsWith('PIN_DB_PASSWORD='))!;
  const url = new URL(process.env.DATABASE_URL!);
  url.username = 'pin';
  url.password = line.slice('PIN_DB_PASSWORD='.length);
  return url.toString();
}

// @req FR-28 FR-34 INV-07
test('Verified installation and run evidence also export as Ink within the authorized workspace', async () => {
  assert.ok('ink' in first.files && first.files.ink);
  assert.equal((await readFile(first.files.ink)).subarray(0, 2).toString(), 'PK');
  const get = (url: string, token: string) =>
    service.app.inject({
      method: 'GET',
      url: '/api/v1' + url + '?format=ink',
      headers: { authorization: 'Bearer ' + token },
    });
  const path = '/admin/iq-oq/reports/' + first.bundle.manifest.id;
  assert.equal((await get(path, employee)).statusCode, 403);
  const iq = await get(path, admin);
  assert.equal(iq.statusCode, 200, iq.body.slice(0, 120));
  assert.equal(iq.headers['content-type'], 'application/vnd.opengxp.ink');
  await service.enableTestModel(admin);
  const created = await service.request('POST', '/runs', employee, {
    mode: 'documents',
    model: 'test',
    preset: 'completeness',
    input: 'Synthetic evidence',
  });
  const source = await service.request('POST', '/runs/' + created.body.id + '/sources', employee, {
    name: 'evidence.txt',
    text: 'Purpose: synthetic',
  });
  assert.equal(source.status, 200);
  const evidence = await get('/runs/' + created.body.id + '/evidence', employee);
  assert.equal(evidence.statusCode, 200, evidence.body.slice(0, 120));
  assert.equal(evidence.headers['cache-control'], 'no-store');
  assert.equal(evidence.rawPayload.subarray(0, 2).toString(), 'PK');
  const artifact = join(service.c.config.artifactDir, source.body.digest);
  await writeFile(artifact, 'changed');
  assert.equal((await get('/runs/' + created.body.id + '/evidence', employee)).statusCode, 409);
  await rm(artifact);
  assert.equal((await get('/runs/' + created.body.id + '/evidence', employee)).statusCode, 409);
});
