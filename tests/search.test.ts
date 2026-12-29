import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { TestService } from './harness.ts';
import type { Scope } from '../apps/server/src/store.ts';
import { mergeConversations } from '../apps/server/src/search.ts';

let service: TestService;
let admin: string, employee: string, reviewer: string, otherEmployee: string;
let chatRun: any, docRun: any, otherChat: any;
const betaPassword = randomBytes(12).toString('hex');

const search = (token: string, q: string, limit?: number) =>
  service.request('GET', `/search?q=${encodeURIComponent(q)}${limit !== undefined ? `&limit=${limit}` : ''}`, token);
const run = async (token: string, body: Record<string, unknown>) =>
  (await service.request('POST', '/runs', token, { model: 'test', ...body })).body;

before(async () => {
  service = await TestService.start();
  admin = await service.login('admin');
  await service.enableTestModel(admin);
  employee = await service.login('employee');
  reviewer = await service.login('reviewer');
  const scope: Scope = { workspace: 'demo', tenant: 'demo-org' };
  const second = service.c.auth.newHuman(
    { id: 'employee2', name: 'Second Employee', role: 'employee', password: service.password },
    scope,
  );
  await service.c.store.put('user', second, scope);
  otherEmployee = await service.login('employee2');
  chatRun = await run(employee, { mode: 'chat', preset: 'general', input: 'zebrafish husbandry notes' });
  otherChat = await run(otherEmployee, { mode: 'chat', preset: 'general', input: 'quokkas private grievance' });
  docRun = await run(employee, { mode: 'documents', preset: 'completeness', input: 'Check the narwhal batch record' });
  await service.request('POST', `/runs/${docRun.id}/sources`, employee, {
    name: 'gowning-sop.md',
    text: 'Line clearance procedure: remove all labels and packaging before the next batch.',
  });
});
after(() => service.close());

// @req FR-24
test('own chat run, conversation title and retained source are found', async () => {
  const chat = (await search(employee, 'zebrafish')).body;
  // A run starts its conversation, titled from the input; the pair is shown once, as the conversation.
  assert.deepEqual(
    chat.map((h: any) => h.kind),
    ['conversation'],
  );
  assert.equal(chat[0].conversationId, chatRun.conversationId);
  assert.equal(chat[0].section, 'chat');
  const source = (await search(employee, 'clearance')).body;
  assert.equal(source[0].kind, 'source');
  assert.equal(source[0].title, 'gowning-sop.md');
  assert.equal(source[0].section, 'documents');
  assert.equal(source[0].runId, docRun.id);
  assert.ok(source[0].snippet.includes('clearance'));
  assert.equal(source[0].review, undefined);
  const created = await service.request('POST', '/conversations', employee, { title: 'Quarterly pangolin plan' });
  const titled = (await search(employee, 'pangolin')).body;
  assert.equal(titled[0].kind, 'conversation');
  assert.equal(titled[0].id, created.body.id);
});

// @req M1-2 INV-09 FR-24
test("another employee's chat is never returned, including to the admin and the reviewer", async () => {
  for (const token of [employee, admin, reviewer]) {
    assert.deepEqual((await search(token, 'quokkas')).body, []);
    assert.deepEqual((await search(token, 'grievance')).body, []);
  }
  assert.equal((await search(otherEmployee, 'quokkas')).body[0].conversationId, otherChat.conversationId);
  // Neither the admin's nor the reviewer's chats leak to the employee either.
  await run(admin, { mode: 'chat', preset: 'general', input: 'admin walrus musing' });
  assert.deepEqual((await search(employee, 'walrus')).body, []);
});

// @req INV-09 FR-24
test('an assigned reviewer finds the controlled run and its sources, labelled, but not chats', async () => {
  for (const token of [reviewer, admin]) {
    const hits = (await search(token, 'narwhal')).body;
    assert.equal(hits[0].runId, docRun.id);
    assert.equal(hits[0].review, true);
    const sources = (await search(token, 'gowning')).body;
    assert.equal(sources[0].kind, 'source');
    assert.equal(sources[0].review, true);
    assert.deepEqual((await search(token, 'zebrafish')).body, []);
  }
  // The assignment is recorded; employees without an assignment never see it.
  assert.deepEqual((await search(otherEmployee, 'narwhal')).body, []);
  const events = await service.c.store.events('demo');
  const reviewed = events.filter(e => e.type === 'search.performed' && e.data.reviewRunIds.length);
  assert.ok(reviewed.length > 0);
  assert.ok(reviewed.every(e => e.data.reviewRunIds.every((id: string) => id === docRun.id)));
});

// @req FR-24
test('approved agents and use cases are searchable', async () => {
  const usecases = (await search(employee, 'synthetic document')).body;
  assert.equal(usecases[0].kind, 'usecase');
  assert.equal(usecases[0].section, 'admin');
  assert.equal(usecases[0].id, 'synthetic-documents');
});

// @req INV-01 FR-24
test('another workspace sees nothing of this one, and nothing of its own leaks back', async () => {
  const created = await service.request('POST', '/workspaces', admin, {
    id: 'beta',
    name: 'Beta workspace',
    adminId: 'beta-admin',
    adminName: 'Beta Administrator',
    adminPassword: betaPassword,
    reason: 'Provision an isolated workspace for search tests',
    password: service.password,
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const betaAdmin = await service.login('beta-admin', betaPassword);
  await service.enableTestModel(betaAdmin, betaPassword);
  for (const q of ['zebrafish', 'narwhal', 'clearance', 'quokkas'])
    assert.deepEqual((await search(betaAdmin, q)).body, [], q);
  const own = await run(betaAdmin, { mode: 'chat', preset: 'general', input: 'beta platypus note' });
  assert.equal((await search(betaAdmin, 'platypus')).body[0].conversationId, own.conversationId);
  assert.deepEqual((await search(employee, 'platypus')).body, []);
});

// @req FR-24 INV-09
test('the query text is never stored in the Trail; only counts and kinds are', async () => {
  const secret = 'zzconfidentialtermzz';
  await run(employee, { mode: 'chat', preset: 'general', input: `${secret} in a run` });
  const found = await search(employee, secret);
  assert.deepEqual(
    found.body.map((h: any) => h.kind),
    ['conversation'],
  );
  const events = await service.c.store.events('demo');
  const searches = events.filter(e => e.type === 'search.performed');
  assert.ok(searches.length > 0);
  assert.ok(!JSON.stringify(events.filter(e => e.type === 'search.performed')).includes(secret));
  const last = searches.at(-1)!;
  assert.equal(last.data.hits, 1);
  assert.deepEqual(last.data.kinds, { conversation: 1 });
  assert.equal(last.actorId, 'employee');
});

// @req FR-24
test('limit and query length are bounded', async () => {
  for (let i = 0; i < 4; i++) await run(employee, { mode: 'chat', preset: 'general', input: `bounded item ${i}` });
  assert.equal((await search(employee, 'bounded')).body.length, 4);
  assert.equal((await search(employee, 'bounded', 3)).body.length, 3);
  assert.equal((await search(employee, 'bounded', 0)).status, 400);
  assert.equal((await search(employee, 'bounded', 51)).status, 400);
  assert.equal((await search(employee, 'a')).status, 400);
  assert.equal((await search(employee, '  a  ')).status, 400);
  assert.equal((await search(employee, 'x'.repeat(201))).status, 400);
  assert.equal((await search(employee, 'x'.repeat(200))).status, 200);
  assert.equal((await service.request('GET', '/search', employee)).status, 400);
  assert.equal((await service.request('GET', '/search?q=bounded')).status, 401);
});

// @req FR-24
test('prefixes and small typos match; ranking puts titles first and is stable', async () => {
  assert.equal((await search(employee, 'zebraf')).body[0].conversationId, chatRun.conversationId);
  assert.equal((await search(employee, 'zebrafich')).body[0].conversationId, chatRun.conversationId);
  assert.equal((await search(employee, 'clearence')).body[0].kind, 'source');
  // A name match outranks a body-only match.
  await service.request('POST', `/runs/${docRun.id}/sources`, employee, {
    name: 'rinsing.md',
    text: 'The gowning room is cleaned weekly.',
  });
  const hits = (await search(employee, 'gowning')).body;
  assert.equal(hits[0].title, 'gowning-sop.md');
  assert.deepEqual((await search(employee, 'gowning')).body, hits);
  assert.ok(hits.every((h: any, i: number) => i === 0 || hits[i - 1].score >= h.score));
});

// @req FR-24
test('a run and its conversation show once; the run stands in only when the match is in its output', () => {
  const base = { snippet: '', section: 'chat', score: 1, conversationId: 'c1' } as const;
  const conversation = { ...base, kind: 'conversation', id: 'c1', title: 'Line clearance', fromOutput: false } as const;
  const inputRun = { ...base, kind: 'run', id: 'r1', runId: 'r1', title: 'Line clearance', fromOutput: false } as const;
  const outputRun = { ...inputRun, snippet: '…clearance steps…', fromOutput: true } as const;
  assert.deepEqual(mergeConversations([inputRun, conversation]), [conversation]);
  const merged = mergeConversations([conversation, outputRun]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].kind, 'run');
  assert.equal(merged[0].title, 'Line clearance');
  assert.equal(merged[0].snippet, '…clearance steps…');
  // A reviewer's run has no conversation hit, so it stays as it is.
  assert.deepEqual(mergeConversations([{ ...inputRun, conversationId: 'other' }]).length, 1);
});

// @req FR-24 INV-09 INV-13
test('search limits eligible rows before opening them and keeps the latest mode outside the run page', async t => {
  const { store } = service.c;
  // Only ids 000–499 fit. The newer private and unrelated records must not displace the boundary hit.
  await store.pool.query(`
    WITH sample AS (
      SELECT n, kind, 'window-'||kind||'-'||lpad(n::text,3,'0') AS id,
        CASE WHEN n>=498 THEN 'capwindow' ELSE 'padding' END AS term
      FROM generate_series(0,502) n CROSS JOIN (VALUES ('run'),('conversation')) AS kinds(kind)
    )
    INSERT INTO records (id,kind,workspace,data)
    SELECT id,kind,'demo',jsonb_build_object('id',id,'workspace','demo','mode','documents',
      'actorId',CASE WHEN n=502 THEN 'employee' ELSE 'employee2' END,
      'private',n=501,'erased',n=498,
      'createdAt',CASE WHEN n>500 THEN '2099-02-01T00:00:00Z' ELSE '2099-01-01T00:00:00Z' END) ||
      CASE WHEN kind='conversation' THEN jsonb_build_object('title',term)
        ELSE jsonb_build_object('input',term,'output','','profile','controlled',
          'conversationId','other-'||n,'status','completed') END
    FROM sample`);
  await store.pool.query(`INSERT INTO records (id,kind,workspace,data) VALUES
    ('old-turn','run','demo','{"id":"old-turn","actorId":"employee2","workspace":"demo","mode":"apps",
      "createdAt":"2025-01-01T00:00:00Z","conversationId":"window-conversation-499"}')`);
  await store.pool.query(`INSERT INTO records (id,kind,workspace,data)
    SELECT 'source-'||n,'source','demo',jsonb_build_object('id','source-'||n,'workspace','demo',
      'runId','window-run-'||n,'name','legacy.md','text','capwindow') FROM generate_series(498,502) n`);
  const lists = t.mock.method(store, 'list');
  const opened = t.mock.method(store, 'openMany');
  const result = await search(otherEmployee, 'capwindow');
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.map((hit: any) => [hit.id, hit.section]).sort(), [
    ['source-499', 'documents'],
    ['window-conversation-499', 'apps'],
    ['window-run-499', 'documents'],
  ]);
  assert(!lists.mock.calls.some(call => call.arguments[0] === 'source'), 'unbounded source list');
  for (const kind of ['run', 'conversation']) {
    assert(!lists.mock.calls.some(call => call.arguments[0] === kind), 'unbounded ' + kind + ' list');
    const page = opened.mock.calls.find(call => call.arguments[0] === kind)!.arguments[1];
    assert.equal(page.length, 500);
    assert(page.every(item => !item.private && item.actorId === 'employee2'));
  }
});
