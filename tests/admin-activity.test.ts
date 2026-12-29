// The admin activity view of the Trail: authority, keyset paging, filters, and that chat content never appears.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { TestService } from './harness.ts';
import { untilTerminal } from './workspace-support.ts';

let service: TestService;
let admin: string, employee: string;
const confirm = (reason = 'Synthetic activity check') => ({ reason, password: service.password });
const activity = (token: string, query = '') => service.request('GET', `/admin/activity${query}`, token);
const setAreas = (areas: string[]) =>
  service.request('PUT', '/admin/people/employee/admin-areas', admin, { areas, ...confirm() });
const setRoles = (roles: string[], reason?: string) =>
  service.request('PUT', '/users/reviewer/roles', admin, { roles, ...confirm(reason) });

before(async () => {
  service = await TestService.start();
  [admin, employee] = await Promise.all(['admin', 'employee'].map(u => service.login(u)));
  await service.enableTestModel(admin);
  await setRoles(['qa'], 'First change');
  await setRoles([], 'Second change');
  await setRoles(['qa'], 'Third change');
  await setRoles([], 'Fourth change');
});
after(() => service?.close());

// @req FR-26 M5-3
test('only security-area holders and full administrators read the activity', async () => {
  assert.equal((await activity(employee)).status, 403);
  await setAreas(['people']);
  assert.equal((await activity(employee)).status, 403);
  await setAreas(['security']);
  assert.equal((await activity(employee)).status, 200);
  assert.equal((await activity(admin)).status, 200);
  await setAreas([]);
});

// @req FR-26
test('items are newest first with a plain summary, the actor name, the target and the reason', async () => {
  const { items } = (await activity(admin, '?type=user.roles-changed')).body;
  assert.equal(items.length, 4);
  assert.ok(items.every((i: any, n: number) => n === 0 || items[n - 1].seq > i.seq));
  assert.equal(items[0].reason, 'Fourth change');
  assert.equal(items[0].actorId, 'admin');
  assert.equal(items[0].target, 'reviewer');
  assert.match(items[0].summary, /^Changed duty roles: .*now: none$/);
  assert.notEqual(items[0].actorName, '');
});

// @req FR-26
test('keyset paging walks every item once, in order, and ends without a cursor', async () => {
  const seen: number[] = [];
  let cursor: string | undefined;
  for (let guard = 0; guard < 20; guard++) {
    const query = `?type=user.roles&limit=3${cursor ? `&cursor=${cursor}` : ''}`;
    const page = (await activity(admin, query)).body;
    seen.push(...page.items.map((i: any) => i.seq));
    cursor = page.next;
    if (!cursor) break;
  }
  assert.equal(seen.length, 4);
  assert.deepEqual(
    seen,
    [...seen].sort((a, b) => b - a),
  );
  assert.equal(new Set(seen).size, 4);
  assert.equal((await activity(admin, '?limit=0')).status, 400);
  assert.equal((await activity(admin, '?limit=101')).status, 400);
});

// @req FR-26
test('filters by type prefix, actor and date range', async () => {
  assert.equal((await activity(admin, '?type=policy')).body.items.length, 1);
  assert.equal((await activity(admin, '?actor=nobody')).body.items.length, 0);
  const all = (await activity(admin, '?actor=admin')).body.items;
  assert.ok(all.length >= 4);
  const today = new Date().toISOString().slice(0, 10);
  assert.equal((await activity(admin, `?actor=admin&from=${today}&to=${today}`)).body.items.length, all.length);
  assert.equal((await activity(admin, '?to=2020-01-01')).body.items.length, 0);
  assert.equal((await activity(admin, '?from=not-a-date')).status, 400);
});

// @req FR-26 INV-09
test('chat content and run events never appear in the activity', async () => {
  const secret = 'SYNTHETIC-CHAT-SECRET-7731';
  const run = await service.request('POST', '/runs', employee, { mode: 'chat', preset: 'general', input: secret });
  assert.equal(run.status, 200, JSON.stringify(run.body));
  await untilTerminal(service, employee, run.body.id);
  const runEvents = await service.c.store.events('demo', run.body.id);
  assert.ok(runEvents.length > 0);
  const { items } = (await activity(admin, '?limit=100')).body;
  const text = JSON.stringify(items);
  assert.ok(!text.includes(secret));
  assert.ok(!items.some((i: any) => i.type.startsWith('run.') || i.type.startsWith('model.attempt')));
  assert.ok(items.every((i: any) => !runEvents.some(e => e.seq === i.seq)));
});
