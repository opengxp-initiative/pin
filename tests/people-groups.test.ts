// Person detail shows where rights come from: the person's groups and their effective duties and areas.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { TestService } from './harness.ts';

let service: TestService;
let admin: string;

before(async () => {
  service = await TestService.start();
  admin = await service.login('admin');
});
after(() => service?.close());

const confirm = () => ({ reason: 'Synthetic group check', password: service.password });
const call = (method: string, path: string, body?: Record<string, unknown>) =>
  service.request(method, path, admin, body && { ...body, ...confirm() });
const detail = async (userId: string) => (await call('GET', `/admin/people/${userId}`)).body;

async function group(name: string, members: string[], extra: Record<string, unknown>) {
  const created = await call('POST', '/admin/groups', { name });
  const id = created.body.id as string;
  await call('POST', `/admin/groups/${id}/members`, { add: members });
  if (extra.grants) assert.equal((await call('PUT', `/admin/groups/${id}`, { grants: extra.grants })).status, 200);
  if (extra.policy)
    assert.equal((await call('PUT', `/admin/groups/${id}/policy`, { policy: extra.policy })).status, 200);
  return id;
}

// @req M5-3 FR-26
test('detail lists the live groups of a person and merges group grants into effective rights', async () => {
  assert.deepEqual((await detail('employee')).groups, []);
  const id = await group('Budget QA', ['employee'], {
    grants: { roles: ['qa'], adminAreas: ['budgets'] },
    policy: { models: ['local'], localOnly: true },
  });
  const bundle = await detail('employee');
  assert.deepEqual(bundle.groups, [
    {
      id,
      name: 'Budget QA',
      source: 'manual',
      grants: { roles: ['qa'], adminAreas: ['budgets'] },
      policy: { models: ['local'], localOnly: true },
    },
  ]);
  assert.deepEqual(bundle.effective, { roles: ['qa'], adminAreas: ['budgets'] });
  assert.deepEqual(bundle.person.roles, [], 'direct rights stay separate from group grants');
  await call('DELETE', `/admin/groups/${id}`, {});
  const after = await detail('employee');
  assert.deepEqual(after.groups, []);
  assert.deepEqual(after.effective, { roles: [], adminAreas: [] });
});

// @req M5-1 M5-3
test('a full administrator gets areas but no duty from a group', async () => {
  const id = await group('Everyone grants', ['admin'], { grants: { roles: ['legal'], adminAreas: ['quality'] } });
  const bundle = await detail('admin');
  assert.equal(bundle.groups.length, 1);
  assert.deepEqual(bundle.effective.roles, []);
  assert.deepEqual(bundle.effective.adminAreas, ['quality']);
  await call('DELETE', `/admin/groups/${id}`, {});
});
