import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TestService, testEvent } from './harness.ts';
import { FakeSmtp } from './smtp-fake.ts';
import { noticesFor, type RuleLookup } from '../apps/server/src/notification-rules.ts';

const SECRET = 'smtp-secret-value-123456';
const POISON = 'MODEL-OUTPUT-AND-SOURCE-TEXT-9f3a';
let service: TestService;
let smtp: FakeSmtp;
let dir: string;
let admin: string, employee: string, reviewer: string;
let runId: string;
const demo = { workspace: 'demo', tenant: 'demo-org' };

before(async () => {
  smtp = await new FakeSmtp().start();
  dir = await mkdtemp(join(tmpdir(), 'pin-mail-'));
  await writeFile(join(dir, 'secret'), SECRET + '\n');
  Object.assign(process.env, {
    PIN_NOTIFIER: 'off',
    PIN_SMTP_ALLOWED_HOSTS: '127.0.0.1',
    PIN_CREDENTIAL_FILE_MAIL_TEST: join(dir, 'secret'),
    PIN_CREDENTIAL_HOSTS_MAIL_TEST: '127.0.0.1',
  });
  service = await TestService.start();
  [admin, employee, reviewer] = await Promise.all(['admin', 'employee', 'reviewer'].map(u => service.login(u)));
  await service.enableTestModel(admin);
  runId = (
    await service.request('POST', '/runs', employee, {
      mode: 'chat',
      model: 'test',
      preset: 'general',
      input: 'Synthetic notification run',
    })
  ).body.id;
});
after(async () => {
  await service.close();
  await smtp.stop();
  await rm(dir, { recursive: true, force: true });
});

const confirm = (reason = 'Synthetic mail setup') => ({ reason, password: service.password });
const provider = (extra: Record<string, unknown> = {}) => ({
  kind: 'smtp',
  host: '127.0.0.1',
  port: smtp.port,
  security: 'none',
  username: 'pin-mailer',
  credentialRef: 'mail-test',
  from: 'pin@example.test',
  publicUrl: 'http://pin.example.test',
  ...confirm(),
  ...extra,
});
const emit = (type: string, data: unknown, actorId = 'reviewer', run: string | undefined = runId) =>
  service.c.store.event({ id: actorId, ...demo }, testEvent(type), data, run);
const outbox = () => service.c.store.list('email-outbox', demo);
const prefs = (token: string, body: unknown) => service.request('PUT', '/me/notification-settings', token, body);

// @req INV-12 M4-6
test('an AWS SES provider is saved with its regional SMTP endpoint', async () => {
  service.c.config.smtpAllowedHosts = ['127.0.0.1', 'email-smtp.eu-central-1.amazonaws.com'];
  try {
    const saved = await service.request(
      'PUT',
      '/admin/email',
      admin,
      provider({ kind: 'ses', region: 'eu-central-1', host: undefined, port: undefined, security: undefined }),
    );
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.provider.host, 'email-smtp.eu-central-1.amazonaws.com');
    assert.equal(saved.body.provider.enabled, false);
  } finally {
    service.c.config.smtpAllowedHosts = ['127.0.0.1'];
  }
});

// @req INV-12 M4-6
test('a non-allowlisted SMTP host is refused, and email cannot be enabled before a successful test send', async () => {
  const refused = await service.request('PUT', '/admin/email', admin, provider({ host: 'smtp.evil.example' }));
  assert.equal(refused.status, 403);
  assert.match(refused.body.error, /not allowlisted/);
  const open = await service.request('PUT', '/admin/email', admin, provider({ security: 'none', host: 'localhost' }));
  assert.equal(open.status, 403, 'localhost is not in the allowlist either');
  assert.equal((await service.request('PUT', '/admin/email', employee, provider())).status, 403);
  const saved = await service.request('PUT', '/admin/email', admin, provider());
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.provider.enabled, false);
  const early = await service.request('POST', '/admin/email/enabled', admin, { enabled: true, ...confirm() });
  assert.equal(early.status, 409);
  smtp.failNext = 1;
  const failed = await service.request('POST', '/admin/email/test', admin, { to: 'admin@example.test', ...confirm() });
  assert.equal(failed.status, 502);
  assert.equal(
    (await service.request('POST', '/admin/email/enabled', admin, { enabled: true, ...confirm() })).status,
    409,
  );
  const sent = await service.request('POST', '/admin/email/test', admin, { to: 'admin@example.test', ...confirm() });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.provider.tested, true);
  const enabled = await service.request('POST', '/admin/email/enabled', admin, { enabled: true, ...confirm() });
  assert.equal(enabled.body.provider.enabled, true);
  // Changing where mail goes invalidates the test and switches email off.
  const changed = await service.request('PUT', '/admin/email', admin, provider({ username: 'someone-else' }));
  assert.deepEqual([changed.body.provider.enabled, changed.body.provider.tested], [false, false]);
  const retest = await service.request('POST', '/admin/email/test', admin, { to: 'admin@example.test', ...confirm() });
  assert.equal(retest.status, 200, JSON.stringify(retest.body));
  const reenabled = await service.request('POST', '/admin/email/enabled', admin, { enabled: true, ...confirm() });
  assert.equal(reenabled.status, 200, JSON.stringify(reenabled.body));
  assert.equal(smtp.messages.at(-1)!.auth.pass, SECRET, 'the server read the secret from its file and used it');
});

// @req INV-08
test('the SMTP secret is in no record, event, log or API response', async () => {
  await service.request('GET', '/admin/email/deliveries', admin);
  const bodies = [
    JSON.stringify((await service.request('GET', '/admin/email', admin)).body),
    JSON.stringify((await service.request('GET', '/admin/email/deliveries', admin)).body),
    JSON.stringify((await service.c.store.pool.query('SELECT data FROM records')).rows),
    JSON.stringify((await service.c.store.pool.query('SELECT payload_text FROM events')).rows),
  ];
  for (const text of bodies) assert.ok(!text.includes(SECRET));
  const view = (await service.request('GET', '/admin/email', admin)).body.provider;
  assert.equal(view.credentialRef, 'mail-test');
  assert.equal(view.secretVariable, 'PIN_CREDENTIAL_FILE_MAIL_TEST');
  assert.equal(view.secretConfigured, true);
});

// @req FR-21 INV-09
test('emails carry a title and a deep link only, and respect each person’s opt-in', async () => {
  assert.equal((await prefs(employee, { email: { uncertain: true } })).status, 400, 'an address is required');
  const set = await prefs(employee, { emailAddress: 'emp@example.test', email: { uncertain: true } });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.equal(set.body.emailAvailable, true);
  const before = smtp.messages.length;
  await emit('command.uncertain', { commandId: 'cmd-mail-leak-7q', reason: POISON, output: POISON });
  await emit('gate.approved', { proposalId: 'proposal-mail-leak-7q', reason: POISON, approvalMeaning: POISON });
  await service.notifier.tick();
  await service.outbox.tick();
  // Opted in to "uncertain" only: one email, though both events produced in-app notices.
  const mails = smtp.messages.slice(before);
  assert.equal(mails.length, 1);
  const body = mails[0].data.replaceAll('=\r\n', '');
  assert.match(body, /A write needs checking/);
  assert.match(body, /http:\/\/pin\.example\.test\/#apps/);
  assert.ok(!body.includes(POISON));
  // Distinctive ids: short ones like 'c1' also occur by chance inside random message ids.
  assert.ok(!body.includes('cmd-mail-leak-7q') && !body.includes('proposal-mail-leak-7q'));
  const queued = (await outbox()).filter(m => m.category === 'uncertain');
  assert.ok(queued.every(m => !m.text.includes(POISON) && !m.subject.includes(POISON)));
  const feed = (await service.request('GET', '/notifications', employee)).body;
  assert.equal(feed.unread, 2);
  assert.deepEqual(feed.items.map((n: any) => n.category).sort(), ['decisions', 'uncertain']);
  assert.ok(!JSON.stringify(feed).includes(POISON));
  // The other person sees nothing of it.
  assert.deepEqual((await service.request('GET', '/notifications', reviewer)).body.items, []);
  assert.equal(
    (await service.request('POST', '/notifications/read', employee, { ids: [feed.items[0].id] })).body.marked,
    1,
  );
  assert.equal((await service.request('GET', '/notifications', employee)).body.unread, 1);
});

// @req FR-21
test('opting out of a category stops both the email and the in-app notice', async () => {
  await prefs(employee, { inApp: { decisions: false }, email: { uncertain: false } });
  const before = smtp.messages.length;
  const seen = (await service.request('GET', '/notifications', employee)).body.items.length;
  await emit('command.uncertain', { commandId: 'c2' });
  await emit('gate.rejected', { proposalId: 'p2' });
  await service.notifier.tick();
  await service.outbox.tick();
  assert.equal(smtp.messages.length, before);
  const items = (await service.request('GET', '/notifications', employee)).body.items;
  assert.equal(items.length, seen + 1, 'only the uncertain notice (in-app stays on) arrived');
});

// @req FR-21
test('the outbox retries with backoff, logs each attempt and gives up after bounded attempts', async () => {
  await prefs(employee, { email: { uncertain: true } });
  smtp.failNext = 2;
  const before = smtp.messages.length;
  // Track the one mail this test creates: creation timestamps can tie within a millisecond.
  const known = new Set((await outbox()).map(m => m.id));
  await emit('command.uncertain', { commandId: 'c3' });
  await service.notifier.tick();
  const mailId = (await outbox()).find(m => !known.has(m.id))!.id;
  const mail = async () => (await outbox()).find(m => m.id === mailId)!;
  await service.outbox.tick();
  let current = await mail();
  assert.deepEqual([current.status, current.attempts], ['pending', 1]);
  assert.match(current.error, /451|try again/i);
  assert.ok(current.nextAttempt > Date.now(), 'backoff applies');
  await service.outbox.tick();
  assert.equal((await mail()).attempts, 1, 'not retried before the backoff has passed');
  for (const attempts of [2, 3]) {
    await service.c.store.put('email-outbox', { ...(await mail()), nextAttempt: 0 }, demo);
    await service.outbox.tick();
    current = await mail();
    assert.equal(current.attempts, attempts);
  }
  assert.equal(current.status, 'sent');
  assert.equal(smtp.messages.length, before + 1);
  const log = (await service.request('GET', '/admin/email/deliveries', admin)).body;
  const entry = log.find((d: { id: string }) => d.id === mailId) ?? log[0];
  assert.equal(entry.status, 'sent');
  assert.equal(entry.attempts, 3);
  // A permanent failure ends as failed.
  smtp.failNext = 99;
  const seen = new Set((await outbox()).map(m => m.id));
  await emit('command.uncertain', { commandId: 'c4' });
  await service.notifier.tick();
  const failingId = (await outbox()).find(m => !seen.has(m.id))!.id;
  const failing = async () => (await outbox()).find(m => m.id === failingId)!;
  for (let i = 0; i < 6; i++) {
    await service.c.store.put('email-outbox', { ...(await failing()), nextAttempt: 0 }, demo);
    await service.outbox.tick();
  }
  assert.deepEqual([(await failing()).status, (await failing()).attempts], ['failed', 5]);
  smtp.failNext = 0;
});

// @req FR-21
test('categories map to the right recipients, and schedule events are consumed defensively', async () => {
  const lookup: RuleLookup = {
    run: async () => ({ actorId: 'owner', reviewers: ['rev1', 'author'] }),
    admins: async () => ['admin', 'author'],
    qaReviewers: async () => ['qa1'],
  };
  const event = (type: string, data: any = {}, actorId = 'author') => ({ seq: 1, type, runId: 'r', actorId, data });
  const who = async (e: ReturnType<typeof event>) =>
    (await noticesFor(e, lookup)).map(n => `${n.category}:${n.recipientId}`);
  assert.deepEqual(await who(event('proposal.created')), ['approvals:rev1']);
  assert.deepEqual(await who(event('gate.approved')), ['decisions:owner']);
  assert.deepEqual(await who(event('command.uncertain')), ['uncertain:owner']);
  assert.deepEqual(await who(event('agent.proposed')), ['approvals:admin']);
  assert.deepEqual(await who(event('budget.threshold', { scope: 'user', subjectId: 'emp', threshold: 80 })), [
    'budget:emp',
  ]);
  assert.deepEqual(await who(event('budget.threshold', { scope: 'team', subjectId: 't', threshold: 100 })), [
    'budget:admin',
    'budget:author',
  ]);
  for (const type of ['schedule.paused', 'schedule.missed', 'schedule.update-available'])
    assert.deepEqual(await who(event(type, { ownerId: 'sam' })), ['schedules:sam']);
  assert.deepEqual(await who(event('schedule.paused', null as any, 'service')), []);
  assert.deepEqual(await who(event('schedule.fired', { outcome: 'completed' })), []);
  assert.deepEqual(await who(event('schedule.fired', { outcome: 'failed', ownerId: 'sam' })), ['schedules:sam']);
  assert.deepEqual(await who(event('schedule.fired', { outcome: 'failed' }, 'sam')), ['schedules:sam']);
  assert.deepEqual(await who(event('something.else')), []);
});

// @req FR-21 FR-12
test('budget thresholds reach the person and the administrators through the notifier', async () => {
  service.c.budget.now = () => new Date(Date.UTC(2031, 1, 10));
  await service.request('PUT', '/admin/budgets/user/employee', admin, { capUsd: 1, ...confirm() });
  await service.c.budget.admit({
    actor: { id: 'employee', ...demo },
    runId: 'budget-run',
    attemptId: 'n-budget-1',
    estimateUsd: 0.85,
    credentialRef: 'acme',
  });
  await service.notifier.tick();
  const mine = (await service.request('GET', '/notifications', employee)).body.items;
  assert.ok(mine.some((n: any) => n.category === 'budget' && /80%/.test(n.title)));
  await service.request('PUT', '/admin/budgets/user/employee', admin, { capUsd: null, ...confirm() });
});

// @req FR-21 INV-01
test('notifications and email settings stay inside their workspace', async () => {
  const created = await service.request('POST', '/workspaces', admin, {
    id: 'beta',
    name: 'Beta',
    adminId: 'beta-admin',
    adminName: 'Beta Admin',
    adminPassword: 'beta-admin-password-123',
    ...confirm('Provision beta'),
  });
  assert.equal(created.status, 200);
  const beta = await service.login('beta-admin', 'beta-admin-password-123');
  assert.equal((await service.request('GET', '/admin/email', beta)).body.provider, undefined);
  assert.deepEqual((await service.request('GET', '/admin/email/deliveries', beta)).body, []);
  assert.deepEqual((await service.request('GET', '/notifications', beta)).body, { unread: 0, items: [] });
  await service.notifier.tick();
  assert.equal((await service.request('GET', '/notifications', beta)).body.items.length, 0);
  assert.equal((await service.request('GET', '/me/notification-settings', beta)).body.emailAvailable, false);
});
