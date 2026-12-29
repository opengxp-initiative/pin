import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { TestService } from './harness.ts';
import { untilTerminal } from './workspace-support.ts';
import { demoScope } from '../apps/server/src/store.ts';
import { PrivateChatSweep } from '../apps/server/src/private-chat-sweep.ts';
import { TrailSummary, defaultReviewSettings } from '../apps/server/src/audit-review-summary.ts';

const MINUTE = 60_000;
let service: TestService;
let sweep: PrivateChatSweep;
let tokens: Record<string, string>;

const call = (method: string, path: string, who: string, body?: unknown) =>
  service.request(method, path, tokens[who], body);
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const later = (minutes: number) => new Date(Date.now() + minutes * MINUTE);
const confirm = (reason = 'Private chat test policy change') => ({ reason, password: service.password });

/** One private turn by `who`, finished. */
async function privateTurn(who: string, input: string, extra: Record<string, unknown> = {}) {
  const created = await call('POST', '/runs', who, { mode: 'chat', preset: 'general', input, private: true, ...extra });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  return untilTerminal(service, tokens[who], created.body.id);
}

async function setPolicy(changes: (policy: any) => void) {
  const policy = (await call('GET', '/policy', 'admin')).body;
  changes(policy);
  const saved = await call('PUT', '/policy', 'admin', { ...policy, ...confirm() });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  return saved.body;
}

async function keyRow(conversationId: string) {
  const rows = await service.c.store.pool.query(
    'SELECT destroyed_at, destroy_reason, wrapped_dek FROM content_keys WHERE workspace=$1 AND conversation_id=$2',
    [demoScope.workspace, conversationId],
  );
  return rows.rows[0];
}

/** Erased means: the key is destroyed and zeroed, and the API returns no text. */
async function assertErased(run: any, reason: RegExp) {
  const key = await keyRow(run.conversationId);
  assert.ok(key.destroyed_at, 'key destroyed');
  assert.match(key.destroy_reason, reason);
  assert.ok(
    key.wrapped_dek.every((byte: number) => byte === 0),
    'wrapped key overwritten',
  );
  const read = (await call('GET', `/runs/${run.id}`, 'employee')).body;
  assert.equal(read.run.erased, true);
  assert.equal(read.run.input, '');
  assert.equal(read.run.output, '');
  assert.ok(
    read.events.some((e: any) => e.erased),
    'sealed Trail fields read as erased',
  );
}

before(async () => {
  service = await TestService.start();
  sweep = new PrivateChatSweep(service.c);
  tokens = {
    admin: await service.login('admin'),
    employee: await service.login('employee'),
    reviewer: await service.login('reviewer'),
  };
  await service.enableTestModel(tokens.admin);
  const lena = service.c.auth.newHuman(
    { id: 'lena', name: 'Lena', role: 'employee', password: service.password },
    demoScope,
  );
  await service.c.store.put('user', lena, demoScope);
  const assigned = await call('PUT', '/users/lena/roles', 'admin', { roles: ['legal'], ...confirm('Legal duty') });
  assert.equal(assigned.status, 200);
  tokens.lena = await service.login('lena');
});
after(() => service.close());

// @req FR-32 INV-13
test('ending a private chat erases its content; a further turn is refused', async () => {
  const run = await privateTurn('employee', 'Private question about pelicans');
  assert.equal(run.output.length > 0, true);
  const other = await call('POST', `/private-chats/${run.conversationId}/end`, 'reviewer');
  assert.equal(other.status, 404, 'only the owner ends it');
  const ended = await call('POST', `/private-chats/${run.conversationId}/end`, 'employee');
  assert.equal(ended.status, 200, JSON.stringify(ended.body));
  assert.deepEqual([ended.body.erased, ended.body.reason], [true, 'destroyed']);
  await assertErased(run, /^private-chat-ended$/);
  const again = await call('POST', '/runs', 'employee', {
    mode: 'chat',
    preset: 'general',
    input: 'One more',
    private: true,
    conversationId: run.conversationId,
  });
  assert.equal(again.status, 409);
  const ordinary = (await call('POST', '/runs', 'employee', { mode: 'chat', preset: 'general', input: 'Ordinary' }))
    .body;
  await untilTerminal(service, tokens.employee, ordinary.id);
  const ended2 = await call('POST', `/private-chats/${ordinary.conversationId}/end`, 'employee');
  assert.equal(ended2.status, 404, 'an ordinary chat is not a private chat');
});

// @req FR-32 INV-13
test('the sweep erases a private chat after its idle limit, which the workspace policy sets', async () => {
  const run = await privateTurn('employee', 'Idle private question');
  assert.equal(await sweep.sweepOnce(later(30)), 0, 'still within the default hour');
  assert.equal((await keyRow(run.conversationId)).destroyed_at, null);
  assert.ok((await sweep.sweepOnce(later(61))) >= 1);
  await assertErased(run, /^private-chat-idle$/);

  await setPolicy(p => (p.privateChat = { enabled: true, maxIdleMinutes: 5 }));
  const short = await privateTurn('employee', 'Short idle question');
  await sweep.sweepOnce(later(6));
  await assertErased(short, /^private-chat-idle$/);
  const invalid = await call('PUT', '/policy', 'admin', {
    ...(await call('GET', '/policy', 'admin')).body,
    privateChat: { enabled: true, maxIdleMinutes: 4 },
    ...confirm(),
  });
  assert.equal(invalid.status, 400);
  await setPolicy(p => (p.privateChat = { enabled: true, maxIdleMinutes: 60 }));
});

// @req FR-32 INV-14 INV-07
test('Trail events of a private run carry no title, input, output or content digest', async () => {
  const input = 'Private note for max.muster@example.com about otters';
  const run = await privateTurn('employee', input);
  const detail = (await call('GET', `/runs/${run.id}`, 'employee')).body;
  const created = detail.events.find((e: any) => e.type === 'run.created');
  assert.deepEqual(Object.keys(created.data).sort(), ['model', 'policyVersion', 'preset', 'private', 'routing']);
  const screened = detail.events.find((e: any) => e.type === 'privacy.screened');
  assert.equal(screened.data.decision, 'warn', 'screening still ran before dispatch');
  assert.deepEqual(screened.data.counts, {}, 'no kind counts for a private chat');
  assert.deepEqual(detail.run.privacy.counts, {});
  const stored = detail.events.map((e: any) => e.payload).join('\n');
  for (const secret of [input, run.output, sha256(input), sha256(run.output), 'otters', 'max.muster'])
    assert.ok(!stored.includes(secret), `stored Trail payloads must not contain ${secret.slice(0, 20)}`);
  assert.ok(!/"title"|requestDigest|outputDigest/.test(stored));
  const conversation = await service.c.store.get('conversation', run.conversationId, demoScope);
  assert.equal(conversation!.title, 'Private chat', 'the title never derives from the content');
  const from = new Date(Date.now() - 10 * MINUTE);
  const summary = await new TrailSummary(service.c.store.pool, demoScope, defaultReviewSettings, new Set()).build(
    from,
    later(1),
  );
  assert.ok(summary.privateChats.runs >= 1, 'the audit-trail review counts private runs');
  assert.ok(!JSON.stringify(summary).includes('otters'));
});

// @req FR-32 INV-02 INV-12
test('hosted routes are refused for a private chat even when the client asks for one', async () => {
  const hosted = await call('POST', '/runs', 'employee', {
    mode: 'chat',
    preset: 'general',
    input: 'Send this to the hosted model',
    private: true,
    model: 'deepseek',
  });
  assert.equal(hosted.status, 403);
  assert.match(hosted.body.error, /company-private models; hosted models are refused/);
  const me = (await call('GET', '/me', 'employee')).body;
  assert.deepEqual(me.privateChat, { enabled: true, maxIdleMinutes: 60, routes: ['test'] });
});

// @req FR-32 INV-01
test('documents, apps, other presets and joining another conversation are refused', async () => {
  for (const body of [
    { mode: 'documents', preset: 'completeness' },
    { mode: 'apps', preset: 'application' },
    { mode: 'chat', preset: 'completeness' },
  ]) {
    const refused = await call('POST', '/runs', 'employee', { ...body, input: 'Private work', private: true });
    assert.equal(refused.status, 403, JSON.stringify(body));
    assert.match(refused.body.error, /no documents, apps, tools, agents or use cases/);
  }
  const run = await privateTurn('employee', 'Private question to join');
  const joined = await call('POST', '/runs', 'employee', {
    mode: 'chat',
    preset: 'general',
    input: 'Ordinary run in a private chat',
    conversationId: run.conversationId,
  });
  assert.equal(joined.status, 409);
  const evidence = await call('GET', `/runs/${run.id}/evidence`, 'employee');
  assert.equal(evidence.status, 409, 'no evidence export of a private chat');
  await call('POST', `/private-chats/${run.conversationId}/end`, 'employee');
});

// @req FR-32 INV-09
test('private chats are never listed or searched, and no other person or admin can open them', async () => {
  const run = await privateTurn('employee', 'Private wombat question');
  assert.ok(!(await call('GET', '/conversations', 'employee')).body.some((c: any) => c.id === run.conversationId));
  assert.deepEqual((await call('GET', '/search?q=wombat', 'employee')).body, []);
  for (const who of ['admin', 'reviewer']) {
    assert.ok([403, 404].includes((await call('GET', `/runs/${run.id}`, who)).status));
    assert.equal((await call('GET', `/conversations/${run.conversationId}`, who)).status, 404);
    assert.deepEqual((await call('GET', '/search?q=wombat', who)).body, []);
    const trail = (await call('GET', '/trail?limit=500', who)).body;
    assert.ok(!trail.some((e: any) => e.runId === run.id), `${who} sees none of its Trail events`);
  }
  await call('POST', `/private-chats/${run.conversationId}/end`, 'employee');
});

// @req FR-32 INV-13 INV-04
test('turning private chat off erases open private chats and refuses new ones', async () => {
  const run = await privateTurn('employee', 'Private question before the policy change');
  await setPolicy(p => (p.privateChat = { enabled: false }));
  await assertErased(run, /^private-chat-disabled$/);
  const me = (await call('GET', '/me', 'employee')).body;
  assert.deepEqual([me.privateChat.enabled, me.privateChat.routes], [false, []]);
  const refused = await call('POST', '/runs', 'employee', {
    mode: 'chat',
    preset: 'general',
    input: 'Private again',
    private: true,
  });
  assert.equal(refused.status, 403);
  // A client that does not send the setting keeps it.
  const { privateChat: _omitted, ...rest } = (await call('GET', '/policy', 'admin')).body;
  const kept = await call('PUT', '/policy', 'admin', { ...rest, ...confirm() });
  assert.equal(kept.body.privateChat.enabled, false);
  await setPolicy(p => (p.privateChat = { enabled: true }));
});

// @req FR-32 INV-13
test('a legal hold on the person or the workspace refuses private chat', async () => {
  for (const scope of [{ type: 'user', id: 'employee' }, { type: 'workspace' }]) {
    const hold = await call('POST', '/legal-holds', 'lena', { scope, ...confirm('Synthetic litigation hold') });
    assert.equal(hold.status, 200, JSON.stringify(hold.body));
    const refused = await call('POST', '/runs', 'employee', {
      mode: 'chat',
      preset: 'general',
      input: 'Private under hold',
      private: true,
    });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error, 'Private chat is unavailable while a legal hold applies');
    const lifted = await call('DELETE', `/legal-holds/${hold.body.id}`, 'lena', confirm('Hold lifted'));
    assert.equal(lifted.status, 200);
  }
  const run = await privateTurn('employee', 'Private after the hold');
  assert.equal(run.status, 'completed');
});

// @req FR-32 INV-11
test('a private chat on a priced private route is charged to the person as an amount', async () => {
  const proposed = await call('POST', '/models', 'admin', {
    route: 'test-priced',
    modelId: 'pin-test',
    endpoint: 'http://127.0.0.1/pin-test-provider',
    location: 'test',
    trust: 'none',
    provenanceKind: 'owned-artifact',
    provenance: 'Synthetic test stream with an internal price',
    dataLocation: 'In-process only',
    inputPricePerMillion: 1,
    outputPricePerMillion: 2,
    ...confirm('Priced synthetic route'),
  });
  assert.equal(proposed.status, 200, JSON.stringify(proposed.body));
  const approved = await call('POST', '/models/test-priced/decision', 'reviewer', {
    decision: 'approve',
    expectedVersion: 1,
    ...confirm('Checked synthetic route'),
  });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  await setPolicy(p => p.models.push('test-priced'));
  const run = await privateTurn('employee', 'Private priced question', { model: 'test-priced' });
  assert.equal(run.status, 'completed', JSON.stringify(run));
  const rows = (
    await service.c.store.pool.query('SELECT actor_id, amount, status, credential FROM reservations WHERE run_id=$1', [
      run.id,
    ])
  ).rows;
  assert.equal(rows.length, 1);
  assert.deepEqual(
    [rows[0].actor_id, rows[0].status, rows[0].credential],
    ['employee', 'settled', 'route:test-priced'],
  );
  assert.ok(Number(rows[0].amount) > 0);
  const events = (await call('GET', `/runs/${run.id}`, 'employee')).body.events;
  const reserved = events.find((e: any) => e.type === 'budget.reserved');
  assert.deepEqual(Object.keys(reserved.data).sort(), ['amount', 'attemptId', 'layers', 'purpose']);
  await call('POST', `/private-chats/${run.conversationId}/end`, 'employee');
});

// @req FR-32 INV-13 INV-06
test('after a restart, the first sweep erases a private chat nobody ended', async () => {
  const run = await privateTurn('employee', 'Private question before a crash');
  await service.simulateCrash();
  // A fresh worker, as a restarted server starts it.
  const restarted = new PrivateChatSweep(service.c);
  assert.ok((await restarted.sweepOnce(later(61))) >= 1);
  await assertErased(run, /^private-chat-idle$/);
});

// @req FR-32 INV-13
test('signing out ends the person’s private chats', async () => {
  const token = await service.login('employee');
  const created = await service.request('POST', '/runs', token, {
    mode: 'chat',
    preset: 'general',
    input: 'Private then sign out',
    private: true,
  });
  const run = await untilTerminal(service, token, created.body.id);
  assert.equal((await service.request('POST', '/auth/logout', token)).status, 200);
  await assertErased(run, /^private-chat-signed-out$/);
});
