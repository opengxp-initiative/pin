import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { demoScope } from '../apps/server/src/store.ts';
import { loadPiiServices } from '../apps/server/src/remote-pii.ts';
import { detectorFixture } from './detector-fixture.ts';
import { defaultChatPolicy, defaultRules, type ChatPolicy, type ModelSpan } from '@pin/privacy';
import { prepareChatInput } from '../apps/web/src/privacy/chatInput.ts';
import { TestService } from './harness.ts';
import { untilTerminal } from './workspace-support.ts';

const mac: ChatPolicy = { ...defaultChatPolicy(), detector: 'mac', masking: 'required' };
const company: ChatPolicy = { ...mac, detector: 'company' };
const input = '📌 Anna Weber visited Orion.';
const hits: ModelSpan[] = [
  { start: 3, end: 13, kind: 'person', score: 0.81 },
  { start: 22, end: 27, kind: 'organization', score: 0.87 },
];

// @req FR-39 INV-14
test('Mac drafts wait for inference, respect thresholds and categories and reject broken offsets', () => {
  const rules = { ...defaultRules(), chat: mac };
  assert.equal(prepareChatInput(input, rules, 'private', false).outgoing, undefined);
  assert.equal(prepareChatInput(input, rules, 'private', false, hits).outgoing, '📌 [PERSON_1] visited Orion.');
  assert.equal(
    prepareChatInput(
      input,
      { ...rules, chat: { ...mac, categories: ['organization'], threshold: 0.85 } },
      'hosted',
      true,
      hits,
    ).outgoing,
    '📌 Anna Weber visited [ORG_1].',
  );
  assert.equal(
    prepareChatInput(input, { ...rules, chat: { ...mac, threshold: 0.85 } }, 'hosted', true, hits).outgoing,
    input,
  );
  for (const invalid of [{ start: 1 }, { end: 50 }, { end: 3 }, { score: NaN }, { score: 1.1 }]) {
    assert.throws(
      () => prepareChatInput(input, rules, 'hosted', true, [{ ...hits[0], ...invalid }]),
      /Invalid detector/,
    );
  }
  rules.kindActions.person = 'block';
  assert.equal(prepareChatInput(input, rules, 'hosted', false, hits).outgoing, undefined);
  rules.kindActions.person = 'allow';
  assert.equal(prepareChatInput(input, rules, 'hosted', true, hits).outgoing, input);
});

// @req FR-39 INV-14
test('rules-only mode ignores model spans and can disable discretionary masks, never required actions', () => {
  const rules = { ...defaultRules(), chat: { ...defaultChatPolicy(), masking: 'policy' as const } };
  const text = input + ' a@example.org';
  assert.equal(prepareChatInput(text, rules, 'hosted', true, hits).outgoing, text);
  rules.kindActions.email = 'mask';
  assert.equal(prepareChatInput(text, rules, 'hosted', true, hits).outgoing, input + ' [EMAIL_1]');
  assert.equal(prepareChatInput('password=fixture', rules, 'private', false).outgoing, 'password=[SECRET]');
  rules.terms.push({ term: 'Weber', category: 'test', action: 'block' });
  assert.equal(prepareChatInput(input, { ...rules, chat: mac }, 'hosted', true, hits).outgoing, undefined);
});

async function fixture(t: import('node:test').TestContext) {
  const s = await TestService.start();
  t.after(() => s.close());
  const admin = await s.login('admin'),
    member = await s.login('employee');
  await s.enableTestModel(admin);
  const { version: _, ...rules } = defaultRules();
  const save = (chat: unknown, expectedVersion?: number, who = admin) =>
    s.request('PUT', '/privacy/screening', who, {
      rules: { ...rules, chat },
      reason: 'Synthetic model test',
      password: s.password,
      expectedVersion,
    });
  const run = (text: string, screeningVersion?: number, privateChat = false) =>
    s.request('POST', '/runs', member, {
      mode: 'chat',
      preset: 'general',
      model: 'test',
      input: text,
      ...(privateChat && { private: true }),
      screeningVersion,
    });
  return { s, save, run, admin, member };
}

// @req FR-39 INV-01 INV-14
test('workspace model selection requires an authorized versioned save and is not reset by legacy clients', async t => {
  const { s, save, run, member, admin } = await fixture(t);
  s.c.config.piiWorkspaces = [];
  assert.equal((await save(mac, 0, member)).status, 403);
  assert.equal((await save(mac)).status, 409);
  assert.equal((await save(company, 0)).status, 409);
  for (const bad of [
    { threshold: 2 },
    { categories: [] },
    { categories: ['person', 'person'] },
    { masking: 'user' },
    { url: 'https://example.org' },
  ]) {
    assert.equal((await save({ ...mac, ...bad }, 0)).status, 400);
  }
  const writes = await Promise.all([save(mac, 0), save(mac, 0)]);
  assert.deepEqual(writes.map(r => r.status).sort(), [200, 409]);
  assert.equal((await save(undefined, 1)).status, 200);
  const bundle = (await s.request('GET', '/privacy/screening/client-rules', member)).body;
  assert.deepEqual(bundle.rules.chat, mac);
  assert.equal((await run(input)).status, 409);
  assert.equal((await run(input, 1)).status, 409);
  const current = await run('a@example.org', bundle.version);
  assert.equal(current.body.input, '[EMAIL_1]');
  await untilTerminal(s, member, current.body.id);
  const events = (await s.request('GET', '/trail', admin)).body;
  assert.ok(events.some((e: any) => e.type === 'privacy.rules-changed' && e.data.chat?.detector === 'mac'));
  assert.equal((await save({ ...defaultChatPolicy(), masking: 'policy' }, 2)).status, 200);
  assert.equal((await run(input, 2)).status, 409);
  const plain = await run('a@example.org');
  assert.equal(plain.body.input, 'a@example.org');
  await untilTerminal(s, member, plain.body.id);
});

const assets = 'apps/desktop/src-tauri/target/pii/gliner';
const installed = existsSync(assets + '/model_q4.onnx') && existsSync('apps/pii/node_modules/onnxruntime-node');

const remote = { ...company, detector: 'remote', serviceId: 'lab' };

// @req FR-40 INV-01 INV-12 INV-14
test('only an admin selects an approved separate service, which sees rule-masked submissions only', async t => {
  const { s, save, run, member, admin } = await fixture(t);
  const lab = await detectorFixture(t, () => hits);
  const target = lab.target;
  for (const address of ['example.org', '0.0.0.0', '169.254.169.254', '8.8.8.8', '::1', '127.1'])
    assert.throws(() => loadPiiServices(JSON.stringify([{ ...target, address }])), /Invalid PIN_PII/);
  assert.throws(() => loadPiiServices(JSON.stringify([target, target])));
  const other = { ...target, id: 'other', workspace: 'other' };
  const foreign = { ...target, id: 'foreign', tenant: 'foreign' };
  s.c.config.piiServices = loadPiiServices(JSON.stringify([target, other, foreign]));
  const user = s.c.auth.newHuman({ id: 'pia', name: 'pia', role: 'employee', password: s.password }, demoScope);
  await s.c.store.put('user', user, demoScope);
  await s.request('PUT', '/users/pia/roles', admin, {
    roles: ['privacy'],
    reason: 'Fixture assignment',
    password: s.password,
  });
  const pia = await s.login('pia');
  assert.equal((await s.request('GET', '/privacy/screening', pia)).status, 200);
  assert.equal((await save(remote, 0, pia)).status, 403);
  assert.equal((await save(remote, 0, member)).status, 403);
  for (const serviceId of ['other', 'foreign', 'unknown'])
    assert.equal((await save({ ...remote, serviceId }, 0)).status, 409);
  for (const invalid of [
    { ...remote, serviceId: undefined },
    { ...remote, url: 'https://example.org' },
    { ...remote, detector: 'mac' },
  ])
    assert.equal((await save(invalid, 0)).status, 400);
  const saved = await save(remote, 0);
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.remoteServices, [{ id: 'lab', label: 'Test lab' }]);
  assert.doesNotMatch(JSON.stringify(saved.body), /127\.0\.0|\.pem|\.key/);
  assert.equal((await save(mac, 1, pia)).status, 403);
  const bundle = (await s.request('GET', '/privacy/screening/client-rules', member)).body;
  assert.equal(bundle.rules.chat.detector, 'remote');
  assert.equal(bundle.rules.chat.serviceId, undefined);
  assert.equal((await run(input, 0)).status, 409);
  assert.equal((await run('a '.repeat(6100))).status, 413);
  assert.equal(lab.seen.length, 0);
  for (const privateChat of [false, true]) {
    const r = await run(input + ' a@example.org password=fixture', privateChat ? 1 : undefined, privateChat);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(lab.seen.at(-1), input + ' [EMAIL_1] password=[SECRET]');
    assert.equal(r.body.input, '📌 [PERSON_1] visited Orion. [EMAIL_1] password=[SECRET]');
    if (privateChat) assert.deepEqual(r.body.privacy.counts, {});
    await untilTerminal(s, member, r.body.id);
  }
  const trail = JSON.stringify((await s.request('GET', '/trail', admin)).body);
  assert.doesNotMatch(trail, /Anna Weber|a@example.org|password=fixture|client\.key|127\.0\.0\.1.*v1\/analyze/);
  assert.match(trail, /"serviceId":"lab"/);
  s.c.config.piiServices = [];
  assert.equal((await run(input)).status, 503);
  assert.equal((await save(defaultChatPolicy(), 1)).status, 200);
  const plain = await run(input);
  assert.equal(plain.body.input, input);
  await untilTerminal(s, member, plain.body.id);
  assert.equal(lab.seen.length, 2);
});

// @req FR-40 INV-12 INV-14
test('remote failures are closed and generic, with no redirects, local fallback or failed run', async t => {
  const { s, save, run } = await fixture(t);
  const lab = await detectorFixture(t, () => {
    throw new Error('Anna Weber');
  });
  const target = lab.target;
  s.c.config.piiServices = [target];
  assert.equal((await save(remote, 0)).status, 200);
  const denied = async () => {
    const r = await run(input);
    assert.equal(r.status, 503);
    assert.doesNotMatch(JSON.stringify(r.body), /Anna|secret|127\.0\.0|\.pem/);
  };
  s.c.config.piiServices = [{ ...target, caFile: target.certFile }];
  await denied();
  s.c.config.piiServices = [
    { ...target, certFile: target.caFile, keyFile: target.keyFile.replace('client.key', 'server.key') },
  ];
  await denied();
  assert.equal(lab.seen.length, 0);
  s.c.config.piiServices = [target];
  await denied();
  assert.equal(lab.seen.length, 1);
  lab.server.removeAllListeners('request');
  let requests = 0;
  for (const [status, body] of [
    [307, ''],
    [200, 'secret'],
    [200, JSON.stringify({ spans: [{ ...hits[0], start: 1 }] })],
    [200, JSON.stringify({ spans: [], text: 'secret' })],
    [200, ' '.repeat(1048577) + '{"spans":[]}'],
  ] as const) {
    lab.server.once('request', (req, res) => {
      requests++;
      req.resume();
      res.writeHead(status, { 'content-type': 'application/json', location: '/elsewhere' }).end(body);
    });
    await denied();
  }
  assert.equal(requests, 5);
  assert.deepEqual(await s.c.store.list('run', demoScope), []);
  assert.deepEqual(await s.c.store.list('conversation', demoScope), []);
});

// @req FR-40 INV-14
test(
  'real GLiNER runs behind the separate mTLS service with no model on the Pin server',
  { skip: !installed },
  async t => {
    const { s, save, run, member } = await fixture(t);
    const { loadDetector } = await import(resolve('apps/pii/gliner.mjs'));
    const lab = await detectorFixture(t, await loadDetector(assets));
    s.c.config.piiDirectory = undefined;
    s.c.config.piiServices = [lab.target];
    assert.equal((await save(remote, 0)).status, 200);
    const created = await run('Am Dienstag besucht Lena Müller die Niederlassung. a@example.org');
    assert.equal(created.status, 200);
    assert.match(created.body.input, /\[PERSON_1\].*\[EMAIL_1\]/);
    await untilTerminal(s, member, created.body.id);
    const detail = await s.request('GET', '/runs/' + created.body.id, member);
    assert.doesNotMatch(JSON.stringify(detail.body), /Müller|a@example/);
  },
);

// @req FR-39 INV-14
test(
  'real company GLiNER masks before storage and dispatch, and fails closed if provisioning is withdrawn',
  { skip: !installed },
  async t => {
    const { s, save, run, member } = await fixture(t);
    s.c.config.piiWorkspaces = ['demo'];
    s.c.config.piiDirectory = assets;
    assert.equal((await save(company, 0)).status, 200);
    for (const text of [
      '📌 We met Anna Weber in Berlin yesterday.',
      'Am Dienstag besucht Lena Müller die Niederlassung.',
    ]) {
      const created = await run(text + ' a@example.org');
      assert.equal(created.status, 200, JSON.stringify(created.body));
      const { id, input, privacy } = created.body;
      assert.match(input, /\[PERSON_1\]/);
      assert.match(input, /\[EMAIL_1\]/);
      assert.equal(privacy.counts.person, 1);
      await untilTerminal(s, member, id);
      const detail = await s.request('GET', '/runs/' + id, member);
      assert.ok(detail.body.run.output.includes(input));
      assert.doesNotMatch(JSON.stringify(detail.body), /Weber|Müller|a@example/);
    }
    s.c.config.piiWorkspaces = [];
    const denied = await run(input);
    assert.equal(denied.status, 503);
    assert.ok(!JSON.stringify(denied.body).includes('Anna'));
  },
);
