// Groups grant duty roles and administration areas; the server resolves them when it builds the actor.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { adminAreas } from '@pin/core';
import { recordIssues } from '@pin/core/records';
import { demoScope } from '../apps/server/src/store.ts';
import { TestService } from './harness.ts';

let service: TestService;
let admin: string, employee: string, reviewer: string;
before(async () => {
  service = await TestService.start();
  admin = await service.login('admin');
  employee = await service.login('employee');
  reviewer = await service.login('reviewer');
});
after(() => service?.close());

const confirm = () => ({ reason: 'Synthetic group check', password: service.password });
const create = (token: string, name: string) => service.request('POST', '/admin/groups', token, { name, ...confirm() });
const grant = (token: string, id: string, grants: unknown) =>
  service.request('PUT', `/admin/groups/${id}`, token, { grants, ...confirm() });
const members = (token: string, id: string, change: { add?: string[]; remove?: string[] }) =>
  service.request('POST', `/admin/groups/${id}/members`, token, { ...change, ...confirm() });
const me = async (token: string) => (await service.request('GET', '/me', token)).body.actor;
const setAreas = (userId: string, areas: string[]) =>
  service.request('PUT', `/admin/people/${userId}/admin-areas`, admin, { areas, ...confirm() });
const events = async (type: string) => (await service.c.store.events('demo')).filter(e => e.type === type);

async function newGroup(name: string, grants?: unknown, people: string[] = []) {
  const made = await create(admin, name);
  assert.equal(made.status, 200, JSON.stringify(made.body));
  if (grants) assert.equal((await grant(admin, made.body.id, grants)).status, 200);
  if (people.length) assert.equal((await members(admin, made.body.id, { add: people })).status, 200);
  return made.body.id as string;
}

// @req M5-3 FR-29
test('group grants apply on the next request and vanish when the member is removed', async () => {
  assert.equal((await service.request('GET', '/admin/budgets', employee)).status, 403);
  const id = await newGroup('Budget owners', { roles: ['qa'], adminAreas: ['budgets'] }, ['employee']);
  const actor = await me(employee);
  assert.deepEqual(actor.roles, ['qa']);
  assert.deepEqual(actor.adminAreas, ['budgets']);
  assert.equal(actor.role, 'employee');
  assert.equal((await service.request('GET', '/admin/budgets', employee)).status, 200);
  assert.equal((await service.request('GET', '/admin/members', employee)).status, 403, 'only the granted area');
  const user = await service.c.store.get('user', 'employee', { workspace: 'demo', tenant: 'demo-org' });
  assert.equal(user?.roles?.length ?? 0, 0, 'the user record keeps only direct grants');
  assert.equal((await members(admin, id, { remove: ['employee'] })).status, 200);
  assert.deepEqual((await me(employee)).roles, []);
  assert.equal((await service.request('GET', '/admin/budgets', employee)).status, 403);
  const changed = (await events('group.members-changed')).filter(e => e.data.groupId === id);
  assert.deepEqual(changed.at(-1)?.data, {
    groupId: id,
    added: [],
    removed: ['employee'],
    members: 0,
    reason: 'Synthetic group check',
  });
  const granted = (await events('group.changed')).find(e => e.data.groupId === id);
  assert.deepEqual(granted?.data.grants, { roles: ['qa'], adminAreas: ['budgets'] });
  assert.ok((await events('group.created')).some(e => e.data.groupId === id && e.data.reason));
});

// @req M5-3 INV-09
test('separation: a full administrator gains no duty from a group, and a group never makes anyone administrator', async () => {
  const id = await newGroup('Privacy office', { roles: ['privacy', 'legal', 'qa'] }, ['admin', 'reviewer']);
  const adminActor = await me(admin);
  assert.deepEqual(adminActor.roles, []);
  assert.equal(adminActor.role, 'admin');
  assert.deepEqual((await me(reviewer)).roles, ['privacy', 'legal', 'qa']);
  assert.equal((await me(reviewer)).role, 'reviewer');
  assert.equal((await grant(admin, id, { roles: ['admin'] })).status, 400);
  assert.equal((await grant(admin, id, { role: 'admin' })).status, 400);
  const raw = await service.request('PUT', `/admin/groups/${id}`, admin, { role: 'admin', ...confirm() });
  assert.equal(raw.status, 400);
  assert.equal(
    (await service.request('PUT', '/admin/people/reviewer/admin-areas', reviewer, { areas: ['people'], ...confirm() }))
      .status,
    403,
  );
  await members(admin, id, { remove: ['admin', 'reviewer'] });
});

// @req M5-3 FR-29
test('a people administrator cannot widen their own authority through groups', async () => {
  await setAreas('employee', ['people']);
  const own = await create(employee, 'Reviewers');
  assert.equal(own.status, 200, JSON.stringify(own.body));
  assert.equal(
    (await grant(employee, own.body.id, { adminAreas: ['budgets'] })).status,
    403,
    'areas: full admins only',
  );
  assert.equal((await grant(employee, own.body.id, { roles: ['qa'] })).status, 200, 'duties: people area');
  assert.equal((await members(employee, own.body.id, { add: ['employee'] })).status, 403, 'not oneself');
  assert.equal((await members(employee, own.body.id, { add: ['reviewer'] })).status, 200);
  assert.deepEqual((await me(employee)).roles, []);

  const areaGroup = await newGroup('Security team', { adminAreas: ['security'] });
  assert.equal((await members(employee, areaGroup, { add: ['reviewer'] })).status, 403);
  assert.equal((await grant(employee, areaGroup, { roles: ['qa'] })).status, 403);
  const rename = await service.request('PUT', `/admin/groups/${areaGroup}`, employee, { name: 'X', ...confirm() });
  assert.equal(rename.status, 403);
  assert.equal((await service.request('DELETE', `/admin/groups/${areaGroup}`, employee, confirm())).status, 403);

  // A group the administrator put them in: they may not change what it grants.
  const theirs = await newGroup('Quality', { roles: ['qa'] }, ['employee']);
  assert.deepEqual((await me(employee)).roles, ['qa']);
  assert.equal((await grant(employee, theirs, { roles: ['qa', 'privacy'] })).status, 403);
  assert.equal((await service.request('GET', '/admin/groups', reviewer)).status, 403, 'no area, no groups');
  await members(admin, theirs, { remove: ['employee'] });
  await setAreas('employee', []);
  assert.equal((await service.request('GET', '/admin/groups', employee)).status, 403);
});

// @req M5-3
test('groups page by name, show members with names, refuse unknown people and need confirmation', async () => {
  for (const name of ['Paging A', 'Paging B', 'Paging C']) await newGroup(name);
  const first = await service.request('GET', '/admin/groups?query=paging&limit=2', admin);
  assert.equal(first.status, 200);
  assert.equal(first.body.total, 3);
  assert.deepEqual(
    first.body.items.map((g: any) => g.name),
    ['Paging A', 'Paging B'],
  );
  const rest = await service.request('GET', `/admin/groups?query=paging&limit=2&cursor=${first.body.next}`, admin);
  assert.deepEqual(
    rest.body.items.map((g: any) => g.name),
    ['Paging C'],
  );
  assert.equal(rest.body.next, undefined);
  assert.equal((await create(admin, 'paging a')).status, 409, 'names are unique, ignoring case');

  const id = first.body.items[0].id;
  assert.equal((await members(admin, id, { add: ['employee', 'reviewer'] })).status, 200);
  const page = await service.request('GET', `/admin/groups/${id}?limit=1`, admin);
  assert.deepEqual(page.body.members.items, [{ id: 'employee', name: 'Demo Employee', active: true }]);
  const next = await service.request('GET', `/admin/groups/${id}?limit=1&cursor=${page.body.members.next}`, admin);
  assert.deepEqual(
    next.body.members.items.map((m: any) => m.id),
    ['reviewer'],
  );
  assert.equal((await members(admin, id, { add: ['nobody'] })).status, 404);
  const tooMany = Array.from({ length: 501 }, (_, i) => `u${i}`);
  assert.equal((await members(admin, id, { add: tooMany })).status, 400);
  const unconfirmed = await service.request('POST', '/admin/groups', admin, { name: 'No reason' });
  assert.equal(unconfirmed.status, 400);
  const wrong = await service.request('POST', '/admin/groups', admin, {
    name: 'Wrong',
    reason: 'Synthetic',
    password: 'x',
  });
  assert.equal(wrong.status, 401);
});

// @req M5-3 FR-29
test('a deleted group lists no one, grants nothing and disappears from the list', async () => {
  const id = await newGroup('Temporary', { adminAreas: ['models'] }, ['employee']);
  assert.deepEqual((await me(employee)).adminAreas, ['models']);
  const removed = await service.request('DELETE', `/admin/groups/${id}`, admin, confirm());
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.deepEqual((await me(employee)).adminAreas, []);
  assert.equal((await service.request('GET', `/admin/groups/${id}`, admin)).status, 404);
  const listed = await service.request('GET', '/admin/groups?query=temporary', admin);
  assert.equal(listed.body.total, 0);
  const deleted = (await events('group.deleted')).find(e => e.data.groupId === id);
  assert.deepEqual(deleted?.data, {
    groupId: id,
    members: 1,
    source: 'manual',
    grants: { adminAreas: ['models'] },
    reason: 'Synthetic group check',
  });
});

// @req M5-3
test('the group record schema knows every administration area', () => {
  const group = {
    id: 'group-x',
    name: 'All areas',
    source: 'manual',
    members: [],
    grants: { roles: ['qa'], adminAreas: [...adminAreas] },
    createdAt: new Date().toISOString(),
    createdBy: 'admin',
  };
  assert.deepEqual(recordIssues('group', group), []);
  assert.notDeepEqual(recordIssues('group', { ...group, grants: { roles: ['admin'] } }), []);
});

const bigIds = Array.from({ length: 130 }, (_, i) => `big${String(i).padStart(3, '0')}`);

let big: Promise<string> | undefined;
const bigGroup = () => (big ??= makeBigGroup());

async function makeBigGroup() {
  for (const id of bigIds) {
    // Names run backwards against ids so name order differs from id order.
    const name = `Big ${String(999 - Number(id.slice(3))).padStart(3, '0')} Tester`;
    const user = service.c.auth.newHuman({ id, name, role: 'employee', password: 'x' }, demoScope);
    await service.c.store.put('user', user, demoScope);
  }
  return newGroup('Big group', undefined, [...bigIds, 'admin']);
}

const detail = (id: string, query = '', token = admin) => service.request('GET', `/admin/groups/${id}${query}`, token);

// @req M5-3 FR-26
test('a large group pages members by name without duplicates and reports the full count', async () => {
  const id = await bigGroup();
  const seen: { id: string; name: string }[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const res = await detail(id, `?limit=40${cursor ? `&cursor=${cursor}` : ''}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.memberCount, 131);
    seen.push(...res.body.members.items);
    cursor = res.body.members.next;
    pages++;
  } while (cursor);
  assert.equal(pages, 4);
  assert.equal(new Set(seen.map(m => m.id)).size, 131);
  const keys = seen.map(m => m.name.toLowerCase());
  assert.deepEqual(keys, [...keys].sort());
  assert.equal(seen[0].id, 'big129', 'sorted by name, not id');
});

// @req M5-3 FR-26
test('memberQuery finds a member on a later page by name or id, literally and case-insensitively', async () => {
  const id = await bigGroup();
  const byName = await detail(id, '?memberQuery=big%20999%20TESTER');
  assert.deepEqual(
    byName.body.members.items.map((m: { id: string }) => m.id),
    ['big000'],
  );
  const byId = await detail(id, '?memberQuery=BIG12&limit=5');
  assert.equal(byId.body.members.items.length, 5);
  assert.equal(byId.body.members.next !== undefined, true);
  const wild = await detail(id, '?memberQuery=%25');
  assert.equal(wild.body.members.items.length, 0, 'wildcards are literal');
  assert.equal(wild.body.memberCount, 131);
  assert.equal((await detail(id, '?memberQuery=nobody-here')).body.members.items.length, 0);
});

// @req M5-3 FR-26
test('viewerIsMember comes from the whole member list and a removed user record stays listed as inactive', async () => {
  const id = await bigGroup();
  const first = await detail(id, '?limit=5');
  assert.equal(
    first.body.members.items.some((m: { id: string }) => m.id === 'admin'),
    false,
    'admin is not on the first page',
  );
  assert.equal(first.body.viewerIsMember, true);
  const other = await newGroup('Not for admin', undefined, ['employee']);
  assert.equal((await detail(other)).body.viewerIsMember, false);
  const ghost = await newGroup('Ghost holder', undefined, []);
  const group = await service.c.store.get('group', ghost, demoScope);
  await service.c.store.put('group', { ...group, members: ['gone-user'] }, demoScope);
  const listed = await detail(ghost);
  assert.deepEqual(listed.body.members.items, [{ id: 'gone-user', name: 'gone-user', active: false }]);
});
