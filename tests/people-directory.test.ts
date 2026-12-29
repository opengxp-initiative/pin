// People directory: search, paging, filters, authority, person detail and confirmed bulk changes.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { demoScope } from '../apps/server/src/store.ts';
import { TestService } from './harness.ts';

let service: TestService;
let admin: string, employee: string;
const zed = Array.from({ length: 60 }, (_, i) => `zed${String(i).padStart(2, '0')}`);

before(async () => {
  service = await TestService.start();
  admin = await service.login('admin');
  employee = await service.login('employee');
  for (const id of zed) {
    const user = service.c.auth.newHuman(
      { id, name: `Zed Tester ${id.slice(3)}`, role: 'employee', password: 'x' },
      demoScope,
    );
    await service.c.store.put('user', user, demoScope);
  }
});
after(() => service?.close());

const confirm = (reason = 'Synthetic directory check') => ({ reason, password: service.password });
const list = (token: string, query = '') => service.request('GET', `/admin/people${query}`, token);
const bulk = (token: string, body: Record<string, unknown>) =>
  service.request('POST', '/admin/people/bulk', token, { ...confirm(), ...body });
const setAreas = (userId: string, areas: string[]) =>
  service.request('PUT', `/admin/people/${userId}/admin-areas`, admin, { areas, ...confirm() });

// @req FR-26 M5-3
test('search is case-insensitive over name and id, and wildcards are literal', async () => {
  const byName = await list(admin, '?query=ZED%20tester%2007');
  assert.deepEqual(
    byName.body.items.map((p: any) => p.id),
    ['zed07'],
  );
  assert.equal((await list(admin, '?query=zed1')).body.total, 10);
  assert.equal((await list(admin, '?query=%25')).body.total, 0);
  const row = (await list(admin, '?query=zed07')).body.items[0];
  assert.deepEqual(row, {
    id: 'zed07',
    name: 'Zed Tester 07',
    role: 'employee',
    roles: [],
    adminAreas: [],
    active: true,
    scimManaged: false,
    linked: false,
  });
});

// @req FR-26 M5-3
test('paging walks every person once in name order with a total, across more than one page', async () => {
  const seen: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const page = await list(admin, `?query=zed&limit=25${cursor ? `&cursor=${cursor}` : ''}`);
    assert.equal(page.status, 200, JSON.stringify(page.body));
    assert.equal(page.body.total, 60);
    seen.push(...page.body.items.map((p: any) => p.id));
    cursor = page.body.next;
    pages++;
  } while (cursor);
  assert.equal(pages, 3);
  assert.deepEqual(seen, zed);
  assert.equal((await list(admin, '?limit=101')).status, 400);
  assert.equal((await list(admin, '?limit=0')).status, 400);
  assert.equal((await list(admin, '?cursor=garbage')).status, 400);
  assert.equal((await list(admin)).body.items.length, 50);
});

// @req FR-26 M5-3
test('filters narrow by role, duty, area, team and status', async () => {
  const roles = await service.request('PUT', '/users/zed01/roles', admin, { roles: ['qa'], ...confirm() });
  assert.equal(roles.status, 200, JSON.stringify(roles.body));
  assert.deepEqual(
    (await list(admin, '?duty=qa')).body.items.map((p: any) => p.id),
    ['zed01'],
  );
  assert.equal((await list(admin, '?role=reviewer')).body.items[0].id, 'reviewer');
  await setAreas('zed02', ['budgets']);
  const areaHolders = (await list(admin, '?area=budgets')).body.items.map((p: any) => p.id);
  assert.ok(areaHolders.includes('zed02') && areaHolders.includes('admin'), 'a full administrator holds every area');
  await setAreas('zed02', []);
  const team = await service.request('POST', '/admin/teams', admin, { name: 'Synthetic Quality', ...confirm() });
  const added = await bulk(admin, { action: 'add-to-team', userIds: ['zed03', 'zed04'], teamId: team.body.id });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.deepEqual(
    (await list(admin, `?team=${team.body.id}`)).body.items.map((p: any) => p.id),
    ['zed03', 'zed04'],
  );
  assert.equal((await list(admin, '?query=zed&status=inactive')).body.total, 0);
  await service.request('POST', '/admin/members/zed05/deactivate', admin, confirm());
  assert.equal((await list(admin, '?query=zed&status=inactive')).body.total, 1);
  assert.equal((await list(admin, '?query=zed&status=active')).body.total, 59);
  await service.request('POST', '/admin/members/zed05/reactivate', admin, confirm());
});

// @req M5-3 FR-29
test('the directory is for people and budgets administrators; apps and other areas are refused', async () => {
  assert.equal((await list(employee)).status, 403);
  assert.equal((await service.request('GET', '/admin/people/zed01', employee)).status, 403);
  await setAreas('employee', ['models']);
  assert.equal((await list(employee)).status, 403);
  await setAreas('employee', ['budgets']);
  assert.equal((await list(employee, '?limit=5')).status, 200, 'the budget view lists people');
  assert.equal((await service.request('GET', '/admin/people/zed01', employee)).status, 200);
  assert.equal((await bulk(employee, { action: 'deactivate', userIds: ['zed09'] })).status, 403);
  await setAreas('employee', ['people']);
  assert.equal((await list(employee)).status, 200);
  // Team changes need the budgets area.
  const team = (await service.request('GET', '/admin/teams', admin)).body[0];
  assert.equal((await bulk(employee, { action: 'add-to-team', userIds: ['zed09'], teamId: team.id })).status, 403);
  await setAreas('employee', []);
  // An app credential never lists people and never appears in the list.
  const key = await service.request('POST', '/api-keys', admin, {
    name: 'Synthetic app',
    scopes: ['runs:read'],
    ...confirm(),
  });
  assert.equal(key.status, 200, JSON.stringify(key.body));
  assert.equal((await list(key.body.token)).status, 403);
  assert.equal((await list(admin, '?query=synthetic%20app')).body.total, 0);
  assert.equal((await service.request('GET', `/admin/people/${key.body.id ?? 'x'}`, admin)).status, 404);
});

// @req FR-26 FR-29
test('a person bundle shows roles, teams, budget, devices, delegations and recent changes only', async () => {
  await service.request('PUT', '/admin/budgets/user/zed03', admin, { capUsd: 12, ...confirm() });
  const detail = await service.request('GET', '/admin/people/zed03', admin);
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.equal(detail.body.person.id, 'zed03');
  assert.equal(detail.body.person.password, undefined);
  assert.equal(detail.body.teams.length, 1);
  assert.equal(detail.body.primaryTeamId, detail.body.teams[0].id);
  assert.equal(detail.body.budget.capUsd, 12);
  assert.equal(detail.body.budget.settledUsd, 0);
  const row = (await list(admin, '?query=zed03&budget=1')).body.items[0];
  assert.deepEqual(row.budget, { capUsd: 12, settledUsd: 0, heldUsd: 0, uncertainUsd: 0 });
  assert.equal((await list(admin, '?query=zed04&budget=1')).body.items[0].budget.capUsd, null);
  assert.deepEqual([detail.body.devices, detail.body.delegations], [[], []]);
  const types = detail.body.events.map((e: any) => e.type);
  assert.deepEqual(types, ['budget.policy-set', 'team.membership-set']);
  assert.equal(detail.body.events[0].actorName, 'Pin Administrator');
  assert.equal(detail.body.events[0].reason, 'Synthetic directory check');
  assert.equal((await service.request('GET', '/admin/people/nobody', admin)).status, 404);
});

// @req FR-26 M5-3
test('bulk deactivate and reactivate answer per person, keep the single-person rules and record one batch event', async () => {
  const before = (await service.c.store.events('demo')).length;
  const out = await bulk(admin, { action: 'deactivate', userIds: ['zed10', 'zed11', 'admin', 'nobody', 'zed10'] });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  const byId = Object.fromEntries(out.body.results.map((r: any) => [r.id, r]));
  assert.equal(out.body.results.length, 4, 'duplicates are applied once');
  assert.equal(byId.zed10.ok, true);
  assert.equal(byId.zed11.ok, true);
  assert.match(byId.admin.error, /your own account/);
  assert.equal(byId.nobody.ok, false);
  assert.equal((await service.c.store.get('user', 'zed10', demoScope))?.active, false);
  const events = (await service.c.store.events('demo')).slice(before);
  const batch = events.filter(e => e.type === 'admin.bulk-change');
  assert.equal(batch.length, 1);
  assert.deepEqual(batch[0].data, {
    action: 'deactivate',
    count: 4,
    succeeded: 2,
    failed: 2,
    reason: 'Synthetic directory check',
  });
  assert.equal(events.filter(e => e.type === 'user.deactivated').length, 2);
  const again = await bulk(admin, { action: 'deactivate', userIds: ['zed10'] });
  assert.match(again.body.results[0].error, /already deactivated/);
  const back = await bulk(admin, { action: 'reactivate', userIds: ['zed10', 'zed11'] });
  assert.deepEqual(
    back.body.results.map((r: any) => r.ok),
    [true, true],
  );
});

// @req M5-3 FR-29
test('bulk duties keep the separation rules: no self-assignment for area holders, none for administrators', async () => {
  await setAreas('employee', ['people']);
  const mine = await bulk(employee, { action: 'set-duties', userIds: ['employee', 'zed20', 'admin'], roles: ['qa'] });
  assert.equal(mine.status, 200, JSON.stringify(mine.body));
  const byId = Object.fromEntries(mine.body.results.map((r: any) => [r.id, r]));
  assert.match(byId.employee.error, /own roles/);
  assert.equal(byId.zed20.ok, true);
  assert.match(byId.admin.error, /Administrators cannot hold/);
  assert.deepEqual((await service.c.store.get('user', 'zed20', demoScope))?.roles, ['qa']);
  assert.equal((await bulk(employee, { action: 'set-duties', userIds: ['zed20'] })).status, 400, 'roles are required');
  await bulk(admin, { action: 'set-duties', userIds: ['zed20'], roles: [] });
  await setAreas('employee', []);
});

// @req M5-3
test('bulk team changes need a known team and leave the primary team consistent', async () => {
  const team = (await service.request('GET', '/admin/teams', admin)).body[0];
  assert.equal((await bulk(admin, { action: 'add-to-team', userIds: ['zed30'], teamId: 'missing' })).status, 404);
  assert.equal((await bulk(admin, { action: 'add-to-team', userIds: ['zed30'] })).status, 400);
  await bulk(admin, { action: 'add-to-team', userIds: ['zed30'], teamId: team.id });
  const gone = await bulk(admin, { action: 'remove-from-team', userIds: ['zed30', 'zed31'], teamId: team.id });
  assert.deepEqual(
    gone.body.results.map((r: any) => r.ok),
    [true, true],
  );
  const membership = await service.c.store.get('team-membership', 'membership:zed30', demoScope);
  assert.deepEqual([membership?.teamIds, membership?.primaryTeamId], [[], null]);
});

// @req FR-26
test('a bulk change needs one to 200 people, a reason and a fresh confirmation', async () => {
  assert.equal((await bulk(admin, { action: 'deactivate', userIds: [] })).status, 400);
  const many = Array.from({ length: 201 }, (_, i) => `x${i}`);
  assert.equal((await bulk(admin, { action: 'deactivate', userIds: many })).status, 400);
  assert.equal((await bulk(admin, { action: 'explode', userIds: ['zed40'] })).status, 400);
  const bare = await service.request('POST', '/admin/people/bulk', admin, { action: 'deactivate', userIds: ['zed40'] });
  assert.ok(bare.status >= 400 && bare.status < 500);
  const wrong = await service.request('POST', '/admin/people/bulk', admin, {
    action: 'deactivate',
    userIds: ['zed40'],
    reason: 'Synthetic wrong password',
    password: 'wrong',
  });
  assert.equal(wrong.status, 401);
  assert.equal((await service.c.store.get('user', 'zed40', demoScope))?.active, true);
});
