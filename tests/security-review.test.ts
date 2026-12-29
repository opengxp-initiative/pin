// Regression tests for the findings fixed in the internal security review (docs/security/security-review-2026-10.md).
import { loadConfig } from '../apps/server/src/config.ts';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { TestService } from './harness.ts';
import { demoScope, digest } from '../apps/server/src/store.ts';
import { permittedHost, readCredential } from '../apps/server/src/credentials.ts';
import { normalizeContent } from '../apps/server/src/registry-model.ts';
import { bodyFingerprint } from '../apps/server/src/idempotency.ts';
import { readable } from '../apps/server/src/pandoc-client.ts';
import { proxyTrust } from '../apps/server/src/rate-limits.ts';
import Fastify from 'fastify';
import { defaultRules, screen } from '@pin/privacy';

let service: TestService;
const tokens: Record<string, string> = {};
let run: any;

before(async () => {
  service = await TestService.start();
  for (const name of ['admin', 'employee', 'reviewer']) tokens[name] = await service.login(name);
  const policy = (await service.request('GET', '/policy', tokens.admin)).body;
  policy.models.push('test');
  await service.request('PUT', '/policy', tokens.admin, {
    ...policy,
    reason: 'Enable the synthetic test route',
    password: service.password,
  });
  run = (
    await service.request('POST', '/runs', tokens.employee, {
      mode: 'documents',
      model: 'test',
      preset: 'completeness',
      input: 'Synthetic SOP checklist',
    })
  ).body;
  assert.ok(run.reviewers.includes('reviewer'));
});
after(() => service.close());

const call = (method: string, path: string, who: string, body?: unknown) =>
  service.request(method, path, tokens[who], body);
const approval = (proposal: any) => ({
  decision: 'approve',
  digest: proposal.digest,
  destination: proposal.destination,
  reason: 'Reviewed synthetic change',
  password: service.password,
  approvalMeaning: 'Reviewed exact change',
});

// @req INV-04 INV-01
test('SR-01 an assigned reviewer cannot author work on someone else run', async () => {
  const text = 'Purpose: synthetic\nScope: synthetic\nProcedure: inspect';
  assert.equal((await call('POST', `/runs/${run.id}/sources`, 'reviewer', { name: 'x.md', text })).status, 403);
  assert.equal((await call('POST', `/runs/${run.id}/analyze`, 'reviewer', {})).status, 403);
  assert.equal((await call('POST', `/runs/${run.id}/apps/lookup`, 'reviewer', { recordId: 'SYN-001' })).status, 403);
  const draft = { kind: 'fixture', content: 'Reviewer-authored change', destination: 'SYN-001' };
  assert.equal((await call('POST', `/runs/${run.id}/proposals`, 'reviewer', draft)).status, 403);
  // The owner still can.
  assert.equal((await call('POST', `/runs/${run.id}/sources`, 'employee', { name: 'x.md', text })).status, 200);
});

// @req INV-04 INV-01
test('SR-01 nobody approves a draft they wrote, and only its author executes it', async () => {
  const record = (await call('GET', '/fixture/records', 'employee')).body[0];
  const proposal = (
    await call('POST', `/runs/${run.id}/proposals`, 'employee', {
      kind: 'fixture',
      content: 'Synthetic reviewed change',
      destination: record.id,
      destinationDigest: record.digest,
    })
  ).body;
  // A draft attributed to the admin (as an older server could record it) cannot be approved by the admin.
  const stored = (await service.c.store.get('proposal', proposal.id, demoScope))!;
  await service.c.store.put('proposal', { ...stored, actorId: 'admin' }, demoScope);
  const self = await call('POST', `/proposals/${proposal.id}/decision`, 'admin', approval(proposal));
  assert.equal(self.status, 403);
  assert.match(self.body.error, /Separation of duties/);
  await service.c.store.put('proposal', stored, demoScope);
  assert.equal((await call('POST', `/proposals/${proposal.id}/decision`, 'reviewer', approval(proposal))).status, 200);
  assert.equal((await call('POST', `/proposals/${proposal.id}/execute`, 'reviewer', {})).status, 403);
  assert.equal((await call('POST', `/proposals/${proposal.id}/execute`, 'employee', {})).body.status, 'succeeded');
});

// @req INV-01 INV-09
test('SR-02 a source is closed to someone who is listed as reviewer but no longer holds the role', async () => {
  const text = 'Purpose: synthetic\nScope: synthetic';
  const source = (await call('POST', `/runs/${run.id}/sources`, 'employee', { name: 'role.md', text })).body;
  assert.equal((await call('GET', `/sources/${source.id}`, 'reviewer')).status, 200);
  const user = (await service.c.store.get('user', 'reviewer', demoScope))!;
  await service.c.store.put('user', { ...user, role: 'employee' }, demoScope);
  try {
    assert.equal((await call('GET', `/sources/${source.id}`, 'reviewer')).status, 403);
  } finally {
    await service.c.store.put('user', user, demoScope);
  }
});

// @req INV-01 FR-11
test('SR-03 the plaintext privacy glossary needs a human session, not a delegated credential', async () => {
  assert.equal((await call('GET', '/privacy/screening', 'admin')).status, 200);
  const key = await call('POST', '/api-keys', 'admin', {
    name: 'Synthetic reader',
    scopes: ['runs:read'],
    reason: 'Synthetic delegation check',
    password: service.password,
  });
  const delegated = await call('POST', '/delegations', 'admin', {
    clientId: key.body.actor.id,
    scopes: ['runs:read'],
    purpose: 'Synthetic delegation',
  });
  const glossary = await service.request('GET', '/privacy/screening', delegated.body.token);
  assert.equal(glossary.status, 403);
});

// @req INV-07
test('SR-04 Trail exports hold the per-workspace append lock', async () => {
  const store = service.c.store;
  const locked: string[] = [];
  const original = store.lockChain.bind(store);
  store.lockChain = async (workspace, client) => {
    locked.push(workspace);
    return original(workspace, client);
  };
  try {
    const pack = await call('GET', `/usecases/${run.usecaseId}/qualification-pack`, 'admin');
    assert.equal(pack.status, 200);
    assert.deepEqual(locked, ['demo']);
  } finally {
    store.lockChain = original;
  }
});

// @req FR-03
test('SR-05 server polling on an event stream does not keep an idle session alive', async () => {
  const token = tokens.employee;
  const live = (await service.c.store.get('run', run.id, demoScope))!;
  await service.c.store.put('run', { ...live, status: 'running' }, demoScope);
  const address = service.app.server.address() as { port: number };
  const abort = new AbortController();
  const response = await fetch(`http://127.0.0.1:${address.port}/api/v1/runs/${run.id}/events/stream`, {
    headers: { authorization: 'Bearer ' + token },
    signal: abort.signal,
  });
  const reading = response.body!.pipeTo(new WritableStream()).catch(() => undefined);
  try {
    const stale = Date.now() - 120_000;
    await service.c.store.pool.query(
      `UPDATE records SET data = jsonb_set(data, '{lastActiveAt}', to_jsonb($2::bigint)) WHERE kind='credential' AND id=$1`,
      [digest(token), stale],
    );
    // The stream rechecks authority every 5 s.
    await new Promise(resolve => setTimeout(resolve, 6_000));
    const credential = (await service.c.store.get('credential', digest(token), demoScope))!;
    assert.equal(credential.lastActiveAt, stale);
  } finally {
    abort.abort();
    await reading;
    await service.c.store.put('run', live, demoScope);
  }
});

// @req INV-08 M4-5
test('SR-06 the idempotency fingerprint carries no credential and is keyed by the client key', () => {
  const body = { usecaseId: 'u', cases: [1] };
  const a = bodyFingerprint('key-one-1234', { ...body, proof: { kind: 'password', password: 'first secret' } });
  const b = bodyFingerprint('key-one-1234', { ...body, password: 'second secret' });
  assert.equal(a, b);
  assert.notEqual(a, bodyFingerprint('key-two-1234', body));
  assert.notEqual(a, digest(JSON.stringify(body)));
});

// @req INV-08 INV-11 INV-12
test('SR-07 the shared DeepSeek key goes only to its own host and only through a priced hosted route', async () => {
  const { credentials } = loadConfig({});
  assert.equal(permittedHost(credentials, 'deepseek', 'https://api.deepseek.com'), true);
  assert.equal(permittedHost(credentials, 'deepseek', 'https://attacker.example/v1'), false);
  await assert.rejects(readCredential(credentials, 'deepseek', 'https://attacker.example'), { statusCode: 403 });
  const bound = loadConfig({ PIN_CREDENTIAL_HOSTS_IDP_SECRET: 'login.example.com' }).credentials;
  assert.equal(permittedHost(bound, 'idp-secret', 'https://login.example.com/tenant/v2.0'), true);
  assert.equal(permittedHost(bound, 'idp-secret', 'https://evil.example'), false);
  const route = {
    route: 'shadow',
    modelId: 'deepseek-flash',
    endpoint: 'https://api.deepseek.com',
    location: 'company-private',
    trust: 'operator-attested',
    provenanceKind: 'mutable-alias',
    provenance: 'Synthetic shadow route for the review',
    dataLocation: 'Synthetic',
    credentialRef: 'deepseek',
  };
  assert.throws(() => normalizeContent(route), /non-zero prices/);
  const free = { ...route, location: 'hosted', trust: 'provider-contract' };
  assert.throws(() => normalizeContent({ ...free, inputPricePerMillion: 0, outputPricePerMillion: 0 }));
  assert.ok(normalizeContent({ ...free, inputPricePerMillion: 0.3, outputPricePerMillion: 1.2 }));
});

// @req INV-10 INV-14
test('SR-08 tracked-change parsing and privacy screening stay linear on hostile input', () => {
  let started = Date.now();
  readable('\\['.repeat(100_000), 'test');
  assert.ok(Date.now() - started < 1000, 'pandoc tracked-change parsing is linear');
  const parsed = readable('Keep [added \\[1\\] text]{.insertion author="Ann" date="2026-01-01T00:00:00Z"}.', 'test');
  assert.equal(parsed.info.trackedChanges, 1);
  // 'A-' once took the address recognizer quadratic time; the email local part did the same on any long word.
  for (const hostile of ['A-'.repeat(100_000), 'a'.repeat(200_000)]) {
    started = Date.now();
    screen(hostile, defaultRules());
    assert.ok(Date.now() - started < 2000, 'privacy screening is linear');
  }
  const found = screen('Sie wohnt in der Hauptstraße 12, Mail anna.mueller@firma.de.', defaultRules()).findings;
  assert.deepEqual(found.map(f => f.kind).sort(), ['address', 'email']);
});

// @req FR-22
test('SR-09 behind a proxy the client address is the one the proxy saw, never a forged leftmost entry', async () => {
  assert.equal(proxyTrust(''), false);
  assert.equal(typeof proxyTrust('1'), 'function');
  assert.equal(proxyTrust('0'), false);
  assert.deepEqual(proxyTrust('10.0.0.0/8, 192.0.2.7'), ['10.0.0.0/8', '192.0.2.7']);
  const app = Fastify({ trustProxy: proxyTrust('1') });
  app.get('/ip', async req => req.ip);
  // The client sent "198.51.100.1"; the proxy appended the address it really saw.
  const seen = await app.inject({ url: '/ip', headers: { 'x-forwarded-for': '198.51.100.1, 203.0.113.9' } });
  assert.equal(seen.body, '203.0.113.9');
  await app.close();
});
