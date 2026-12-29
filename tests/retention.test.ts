import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { TestService } from './harness.ts';
import { untilTerminal } from './workspace-support.ts';
import { annex22, Qualifier } from './qualification-support.ts';
import { demoScope, type Db } from '../apps/server/src/store.ts';
import { RetentionSweep, computeStamps } from '../apps/server/src/retention-sweep.ts';
import { defaultRetention } from '../apps/server/src/retention-policy.ts';

const DAY = 86400000;
const marker = 'ZQX-retention-marker';
let service: TestService;
let sweep: RetentionSweep;
let owner: pg.Pool;
let tokens: Record<string, string>;
let hooked: string[] = [];

const call = (method: string, path: string, token?: string, body?: unknown) =>
  service.request(method, path, token, body);
const later = (days: number) => new Date(Date.now() + days * DAY);
const chat = async (token: string, input = `${marker} chat`, conversationId?: string) => {
  const run = (
    await call('POST', '/runs', token, { mode: 'chat', model: 'test', preset: 'general', input, conversationId })
  ).body;
  await untilTerminal(service, token, run.id);
  return run;
};
const exists = async (kind: string, id: string) => (await service.c.store.get(kind, id, demoScope)) !== undefined;
const tombstones = async () =>
  (await service.c.store.events('demo')).filter(event => event.type === 'retention.expired');

before(async () => {
  service = await TestService.start();
  sweep = new RetentionSweep(service.c, async (_scope, conversationId) => {
    hooked.push(conversationId);
  });
  owner = new pg.Pool({ connectionString: ownerUrl(), max: 2 });
  tokens = { admin: await service.login('admin'), employee: await service.login('employee') };
  tokens.reviewer = await service.login('reviewer');
  await service.enableTestModel(tokens.admin);
  // Two duty-role holders who are ordinary employees otherwise.
  for (const id of ['pia', 'lena']) {
    const user = service.c.auth.newHuman({ id, name: id, role: 'employee', password: service.password }, demoScope);
    await service.c.store.put('user', user, demoScope);
  }
  const assign = (user: string, roles: string[]) =>
    call('PUT', `/users/${user}/roles`, tokens.admin, {
      roles,
      reason: 'Assign duty role',
      password: service.password,
    });
  assert.equal((await assign('pia', ['privacy'])).status, 200);
  assert.equal((await assign('lena', ['legal'])).status, 200);
  tokens.pia = await service.login('pia');
  tokens.lena = await service.login('lena');
});
after(async () => {
  await owner.end();
  await service.close();
});

function ownerUrl() {
  const env = Object.fromEntries(
    readFileSync(process.env.PIN_TEST_ENV_FILE ?? 'secrets/deploy.env', 'utf8')
      .trim()
      .split('\n')
      .map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );
  const root = new URL(
    process.env.PIN_TEST_ROOT_DATABASE_URL ??
      `postgres://pin:${env.PIN_DB_PASSWORD}@127.0.0.1:${process.env.PIN_TEST_DB_PORT ?? 55432}/pin`,
  );
  root.pathname = new URL(process.env.DATABASE_URL!).pathname;
  return root.toString();
}

// @req INV-07 INV-13 M0-2
test('the runtime role cannot delete or truncate records, events or reservations', async () => {
  const app = service.c.store.pool;
  for (const table of ['records', 'events', 'reservations']) {
    await assert.rejects(app.query(`DELETE FROM ${table}`), /permission denied/);
    await assert.rejects(app.query(`TRUNCATE ${table}`), /permission denied/);
  }
  // Only the definer function may delete, and the role may call just that one.
  await assert.rejects(
    app.query(`SELECT set_config('pin.expiring','on',false); DELETE FROM records`),
    /permission denied/,
  );
});

// @req INV-07 INV-13 M0-2
test('the delete trigger blocks protected kinds, the Trail and truncation even for the owner role', async () => {
  const run = await chat(tokens.employee);
  await service.c.store.put('source', { id: 'src-guard', workspace: 'demo' }, demoScope);
  await assert.rejects(
    owner.query(`DELETE FROM records WHERE id='src-guard'`),
    /Protected record cannot be deleted: source/,
  );
  await assert.rejects(owner.query(`DELETE FROM events`), /cannot be deleted from/);
  await assert.rejects(owner.query(`DELETE FROM reservations`), /cannot be deleted from/);
  for (const table of ['records', 'events', 'reservations'])
    await assert.rejects(owner.query(`TRUNCATE ${table}`), /cannot be truncated/);
  // Ordinary chats are deletable only inside the expiry function, never directly.
  await assert.rejects(
    owner.query(`DELETE FROM records WHERE id=$1`, [run.id]),
    /Protected record cannot be deleted: run/,
  );
  await assert.rejects(
    owner.query(`SELECT set_config('pin.expiring','on',false); DELETE FROM records WHERE kind='usecase'`),
    /Protected record/,
  );
});

// @req INV-13 FR-10
test('a follow-up committed during the sweep postpones expiry of the entire chat', async t => {
  const first = await chat(tokens.employee);
  await owner.query(
    `UPDATE records SET data=jsonb_set(data,'{createdAt}',to_jsonb($1::text))
     WHERE workspace='demo' AND id=ANY($2)`,
    [later(-100).toISOString(), [first.id, first.conversationId]],
  );
  const store = service.c.store;
  const lock = store.lockChain.bind(store);
  let latest: string | undefined;
  t.mock.method(
    store,
    'lockChain',
    async (workspace: string, tx: Db) => {
      latest = (await chat(tokens.employee, 'Fresh turn', first.conversationId)).id;
      await lock(workspace, tx);
    },
    { times: 1 },
  );
  const expiry = new RetentionSweep(service.c);
  await expiry.sweepOnce();
  assert.ok(latest);
  assert.ok(await exists('conversation', first.conversationId));
  assert.ok(await exists('run', first.id));
  assert.equal((await store.get('run', latest, demoScope))?.input, 'Fresh turn');
  await expiry.sweepOnce(later(1));
  assert.ok(await exists('run', first.id));
});

// @req INV-13 FR-10
test('a later controlled turn protects an already stamped chat just as it protects an unstamped one', async () => {
  const first = await chat(tokens.employee);
  await sweep.sweepOnce(later(1));
  const second = await chat(tokens.employee);
  for (const run of [first, second]) {
    const result = await call('POST', '/runs', tokens.employee, {
      conversationId: run.conversationId,
      mode: 'documents',
      model: 'test',
      preset: 'completeness',
      input: 'Synthetic controlled turn',
    });
    assert.equal(result.body.profile, 'controlled');
  }
  await sweep.sweepOnce(later(2));
  const pending = await owner.query(
    "SELECT id FROM records WHERE workspace='demo' AND id=ANY($1) AND retain_until IS NOT NULL",
    [[first.id, first.conversationId]],
  );
  assert.equal(pending.rowCount, 0, 'controlled conversations lose future deadlines too');
  await sweep.sweepOnce(later(100));
  for (const run of [first, second]) {
    assert.ok(await exists('run', run.id));
    assert.ok(await exists('conversation', run.conversationId));
  }
});

// @req INV-13 FR-10
test('chat activity and individual agent deadlines determine the last expiry in each conversation', () => {
  const time = (day: number) => new Date(day * DAY).toISOString();
  const stamps = computeStamps(
    ['mixed', 'only', 'empty', 'protected'].map(id => ({ id, createdAt: time(0) })),
    [
      { id: 'a', conversationId: 'mixed', createdAt: time(1) },
      { id: 'b', conversationId: 'only', createdAt: time(2), preset: 'agent' },
      { id: 'c', conversationId: 'mixed', createdAt: time(4), preset: 'agent' },
      { id: 'd', conversationId: 'mixed', createdAt: time(3) },
    ],
    defaultRetention,
    new Map(),
    new Set(['protected']),
  );
  assert.deepEqual(
    stamps.map(s => [s.id, s.retentionClass, s.retainUntil.getTime() / DAY]),
    [
      ['a', 'chat', 93],
      ['c', 'agent-run', 94],
      ['d', 'chat', 93],
      ['mixed', 'chat', 94],
      ['b', 'agent-run', 92],
      ['only', 'agent-run', 92],
      ['empty', 'chat', 90],
    ],
  );
});

// @req INV-13 FR-10
test('expiry deletes only expired ordinary chats and writes tombstones without content', async () => {
  const old = await chat(tokens.employee);
  const controlled = (
    await call('POST', '/runs', tokens.employee, {
      mode: 'documents',
      model: 'test',
      preset: 'completeness',
      input: `${marker} controlled`,
    })
  ).body;
  assert.equal(controlled.profile, 'controlled');
  assert.equal(await sweep.sweepOnce(later(30)), 0, 'nothing is due after 30 of 90 days');
  assert.ok(await exists('run', old.id));
  const eventCount = (await service.c.store.events('demo')).length;
  hooked = [];
  const removed = await sweep.sweepOnce(later(100));
  assert.ok(removed >= 2, 'the conversation and its run expire');
  assert.equal(await exists('run', old.id), false);
  assert.equal(await exists('conversation', old.conversationId), false);
  assert.deepEqual(hooked.includes(old.conversationId), true, 'onConversationExpired ran for the conversation');
  assert.ok(await exists('run', controlled.id), 'controlled run survives');
  const marks = (await tombstones()).filter(event => event.data.id === old.id || event.data.id === old.conversationId);
  assert.equal(marks.length, 2);
  for (const mark of marks) {
    assert.deepEqual(Object.keys(mark.data).sort(), ['class', 'id', 'kind', 'policyVersion']);
    assert.ok(!mark.payload!.includes(marker));
  }
  assert.ok((await service.c.store.events('demo')).length > eventCount, 'the Trail only grows');
  assert.equal(await sweep.sweepOnce(later(100)), 0, 'a second sweep finds nothing and adds no duplicate tombstones');
  // Far in the future the controlled run is still kept: only a reviewed disposition could remove it.
  await sweep.sweepOnce(later(5000));
  assert.ok(await exists('run', controlled.id));
});

// @req FR-10 INV-13
test('a legal hold blocks expiry until lifted, and is recorded in the Trail', async () => {
  const run = await chat(tokens.employee);
  const denied = await call('POST', '/legal-holds', tokens.admin, {
    scope: { type: 'workspace' },
    reason: 'Admin is not legal',
    password: service.password,
  });
  assert.equal(denied.status, 403);
  const hold = await call('POST', '/legal-holds', tokens.lena, {
    scope: { type: 'workspace' },
    reason: 'Synthetic litigation',
    password: service.password,
  });
  assert.equal(hold.status, 200, JSON.stringify(hold.body));
  assert.equal(await sweep.sweepOnce(later(400)), 0);
  assert.ok(await exists('run', run.id));
  const direct = await owner.query(`SELECT count(*) FROM pin_expire_records('demo', $1)`, [later(400)]);
  assert.equal(Number(direct.rows[0].count), 0, 'the definer function itself honours the hold');
  assert.equal(
    (
      await call('DELETE', `/legal-holds/${hold.body.id}`, tokens.employee, {
        reason: 'No authority',
        password: service.password,
      })
    ).status,
    403,
  );
  const lifted = await call('DELETE', `/legal-holds/${hold.body.id}`, tokens.lena, {
    reason: 'Matter closed',
    password: service.password,
  });
  assert.equal(lifted.status, 200);
  assert.equal(lifted.body.active, false);
  const types = (await service.c.store.events('demo')).map(event => event.type);
  assert.ok(types.includes('legal-hold.set') && types.includes('legal-hold.lifted'));
  assert.ok((await sweep.sweepOnce(later(400))) >= 2);
  assert.equal(await exists('run', run.id), false);
});

// @req FR-10
test('user and conversation scoped holds protect only their scope', async () => {
  const mine = await chat(tokens.employee);
  const other = await chat(tokens.reviewer);
  const hold = await call('POST', '/legal-holds', tokens.lena, {
    scope: { type: 'user', id: 'employee' },
    reason: 'Synthetic custodian hold',
    password: service.password,
  });
  assert.equal(hold.status, 200);
  await sweep.sweepOnce(later(400));
  assert.ok(await exists('run', mine.id));
  assert.equal(await exists('run', other.id), false);
  const missing = await call('POST', '/legal-holds', tokens.lena, {
    scope: { type: 'conversation', id: 'nope' },
    reason: 'Unknown conversation',
    password: service.password,
  });
  assert.equal(missing.status, 404);
  const listing = await call('GET', '/legal-holds', tokens.pia);
  assert.equal(listing.status, 200);
  assert.ok(!JSON.stringify(listing.body).includes(marker), 'metadata only');
  assert.equal((await call('GET', '/legal-holds', tokens.employee)).status, 403);
  await call('DELETE', `/legal-holds/${hold.body.id}`, tokens.lena, { reason: 'Done', password: service.password });
  await sweep.sweepOnce(later(400));
  assert.equal(await exists('run', mine.id), false);
});

// @req FR-10 INV-13
test('a user can shorten but never lengthen chat retention, and cannot touch controlled retention', async () => {
  const initial = await call('GET', '/me/retention', tokens.employee);
  assert.equal(initial.body.chat.effectiveDays, 90);
  assert.deepEqual(initial.body.chat.options, [30, 60, 90]);
  assert.equal(initial.body.controlled.userControl, false);
  assert.equal((await call('PUT', '/me/retention', tokens.employee, { chatDays: 180 })).status, 400);
  assert.equal((await call('PUT', '/me/retention', tokens.employee, { chatDays: null })).status, 200);
  assert.equal((await call('PUT', '/me/retention', tokens.employee, { chatDays: 30, controlledDays: 1 })).status, 400);
  assert.equal((await call('PUT', '/me/retention', tokens.employee, { controlledDays: 1 })).status, 400);
  const run = await chat(tokens.employee);
  const controlled = (
    await call('POST', '/runs', tokens.employee, {
      mode: 'documents',
      model: 'test',
      preset: 'completeness',
      input: 'Synthetic controlled',
    })
  ).body;
  const shorter = await call('PUT', '/me/retention', tokens.employee, { chatDays: 30 });
  assert.equal(shorter.status, 200);
  assert.equal(shorter.body.chat.effectiveDays, 30);
  await sweep.sweepOnce(later(31));
  assert.equal(await exists('run', run.id), false, 'the shorter choice applies');
  assert.ok(await exists('run', controlled.id), 'the shorter choice never reaches controlled records');
  await call('PUT', '/me/retention', tokens.employee, { chatDays: null });
});

// @req FR-10 M5-1
test('the admin policy bounds apply, with reason, reauthentication and a Trail event', async () => {
  const current = (await call('GET', '/retention/policy', tokens.admin)).body;
  assert.equal(current.chat.defaultDays, 90);
  assert.equal(current.agentRun.defaultDays, 90);
  assert.equal(current.telemetry.defaultDays, 30);
  const { version, chat, agentRun, telemetry, backupDays } = current;
  const base = { version, chat, agentRun, telemetry, backupDays };
  const change = (patch: Record<string, unknown>, token = tokens.admin, password = service.password) =>
    call('PUT', '/retention/policy', token, { ...base, ...patch, reason: 'Shorten chat retention', password });
  assert.equal((await change({ chat: { defaultDays: 60, maxDays: 800 } })).status, 400, 'maximum is 730');
  assert.equal((await change({ chat: { defaultDays: 400, maxDays: 365 } })).status, 400, 'default above maximum');
  assert.equal((await change({ telemetry: { defaultDays: 30, maxDays: 120 } })).status, 400);
  assert.equal((await change({ chat: { defaultDays: 60, maxDays: 365 } }, tokens.admin, 'wrong-password')).status, 401);
  assert.equal((await change({ chat: { defaultDays: 60, maxDays: 365 } }, tokens.employee)).status, 403);
  const saved = await change({ chat: { defaultDays: 60, maxDays: 365 } }, tokens.pia);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.version, 1);
  assert.equal((await change({})).status, 409, 'stale version');
  assert.deepEqual((await call('GET', '/me/retention', tokens.employee)).body.chat.options, [30, 60]);
  assert.equal((await call('PUT', '/me/retention', tokens.employee, { chatDays: 90 })).status, 400);
  const event = (await service.c.store.events('demo')).filter(e => e.type === 'retention.policy-updated').at(-1)!;
  assert.equal(event.data.reason, 'Shorten chat retention');
  await owner.query(`UPDATE records SET data = data || '{"x":1}' WHERE id='retention-policy:v1'`).then(
    () => assert.fail('revision is immutable'),
    error => assert.match(String(error), /immutable/),
  );
});

// @req INV-09 M1-2 INV-01
test('roles: only an admin assigns them, never to an administrator, and neither role reads chats', async () => {
  const body = { roles: ['legal'], reason: 'Try to self-assign', password: service.password };
  assert.equal((await call('PUT', '/users/employee/roles', tokens.employee, body)).status, 403);
  assert.equal((await call('PUT', '/users/admin/roles', tokens.admin, body)).status, 409);
  assert.equal((await call('PUT', '/users/employee/roles', tokens.admin, { ...body, roles: ['root'] })).status, 400);
  const listed = (await call('GET', '/users', tokens.admin)).body;
  assert.deepEqual(listed.find((u: any) => u.id === 'pia').roles, ['privacy']);
  assert.equal((await call('GET', '/users', tokens.pia)).status, 403);
  const roleEvent = (await service.c.store.events('demo')).filter(e => e.type === 'user.roles-changed');
  assert.ok(roleEvent.length >= 2);
  const run = await chat(tokens.employee, `${marker} private`);
  for (const token of [tokens.pia, tokens.lena, tokens.admin]) {
    assert.equal((await call('GET', `/conversations/${run.conversationId}`, token)).status, 404);
    assert.equal((await call('GET', `/runs/${run.id}`, token)).status, 403);
    assert.ok(!JSON.stringify((await call('GET', '/conversations', token)).body).includes(run.conversationId));
    assert.ok(!JSON.stringify((await call('GET', '/retention/policy', token)).body).includes(marker));
  }
});

// @req FR-10 INV-01
test('workspace isolation: policy, holds and expiry stay inside their workspace', async () => {
  const password = 'beta-password-123456';
  const created = await call('POST', '/workspaces', tokens.admin, {
    id: 'beta',
    name: 'Beta',
    adminId: 'beta-admin',
    adminName: 'Beta Admin',
    adminPassword: password,
    reason: 'Provision isolated workspace',
    password: service.password,
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const betaAdmin = await service.login('beta-admin', password);
  await service.enableTestModel(betaAdmin, password);
  assert.equal((await call('GET', '/retention/policy', betaAdmin)).body.version, 0, 'beta has its own policy');
  assert.equal((await call('GET', '/legal-holds', betaAdmin)).body.length, 0);
  const theirs = await chat(betaAdmin, 'Synthetic beta chat');
  const hold = await call('POST', '/legal-holds', tokens.lena, {
    scope: { type: 'workspace' },
    reason: 'Demo workspace hold',
    password: service.password,
  });
  const mine = await chat(tokens.employee);
  await sweep.sweepOnce(later(400));
  const beta = await service.c.store.requireScope('beta');
  assert.equal(await service.c.store.get('run', theirs.id, beta), undefined, 'a demo hold does not protect beta');
  assert.ok(await exists('run', mine.id), 'the demo hold still protects demo');
  assert.equal(
    (
      await call('POST', '/legal-holds', tokens.lena, {
        scope: { type: 'conversation', id: theirs.conversationId },
        reason: 'Cross-workspace',
        password: service.password,
      })
    ).status,
    404,
  );
  assert.equal(
    (await call('GET', '/me/retention', betaAdmin)).body.chat.defaultDays,
    90,
    'demo policy v1 does not leak',
  );
  await call('DELETE', `/legal-holds/${hold.body.id}`, tokens.lena, { reason: 'Done', password: service.password });
});

// @req INV-13 FR-08
test('a controlled use case cannot be approved without a retention period', async () => {
  const propose = (extra: Record<string, unknown>) =>
    call('POST', '/usecases', tokens.admin, {
      name: 'Retention gated use case',
      classification: 'controlled-assistance',
      rationale: 'Synthetic check that approval needs a retention period.',
      reviewers: ['reviewer'],
      reason: 'Register synthetic use case',
      password: service.password,
      ...extra,
    });
  const without = (await propose({})).body;
  const refused = await call('POST', `/usecases/${without.id}/decision`, tokens.reviewer, {
    decision: 'approve',
    expectedVersion: 1,
    reason: 'Looks fine',
    password: service.password,
  });
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /retention period/);
  const revised = await call('POST', `/usecases/${without.id}/revisions`, tokens.admin, {
    retentionDays: 3650,
    reason: 'Quality owner set the period',
    password: service.password,
  });
  assert.equal(revised.status, 200);
  assert.equal(revised.body.retentionDays, 3650);
  // With a period set, the remaining gates are the Annex 22 record and its qualification.
  const withPeriod = (await propose({ retentionDays: 365, annex22: annex22() })).body;
  const version = await new Qualifier(service, tokens, service.password).qualifyAndApprove(withPeriod.id);
  const head = await service.c.store.get('usecase', withPeriod.id, demoScope);
  assert.equal(head?.approvedVersion, version);
});

// @req INV-13 FR-10
test('a preference extension committed during stamping prevents expiry under the old deadline', async t => {
  const first = await chat(tokens.employee);
  const preference = (chatDays: number | null) => call('PUT', '/me/retention', tokens.employee, { chatDays });
  assert.equal((await preference(7)).status, 200);
  const store = service.c.store;
  const lock = store.lockChain.bind(store);
  t.mock.method(
    store,
    'lockChain',
    async (workspace: string, tx: Db) => {
      assert.equal((await preference(null)).status, 200);
      await lock(workspace, tx);
    },
    { times: 1 },
  );
  await sweep.sweepOnce(later(10));
  assert.ok(await exists('run', first.id));
  await sweep.sweepOnce(later(10));
  assert.ok(await exists('conversation', first.conversationId));
});
