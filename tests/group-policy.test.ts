// Group policy rules: a group narrows the models, tools and presets its members may use, never beyond the workspace.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Policy } from '@pin/core';
import { effectivePolicy } from '../apps/server/src/group-policy.ts';
import { TestService } from './harness.ts';

const base = {
  version: 3,
  localOnly: false,
  models: ['local', 'deepseek', 'test'],
  presets: ['general', 'completeness', 'application'],
  tools: ['documents.read', 'documents.write', 'apps.lookup'],
  destinations: ['fixture'],
  defaultModels: { chat: 'deepseek', documents: 'local' },
} as Policy;

// @req M5-1 INV-09
test('without rule groups the workspace policy applies unchanged', () => {
  assert.equal(effectivePolicy(base, []), base);
});

// @req M5-1
test('rules narrow each list, a group without a list allows the workspace list, and nothing goes beyond it', () => {
  const qa = effectivePolicy(base, [{ models: ['local', 'unknown-route'], tools: ['documents.read'] }]);
  assert.deepEqual(qa.models, ['local']);
  assert.deepEqual(qa.tools, ['documents.read']);
  assert.deepEqual(qa.presets, base.presets);
  assert.deepEqual(qa.defaultModels, { documents: 'local' }, 'a default the person may not use is dropped');
  // Two groups: the person gets what at least one of them allows.
  const both = effectivePolicy(base, [{ models: ['local'] }, { models: ['test'], tools: [] }]);
  assert.deepEqual(both.models, ['local', 'test']);
  assert.deepEqual(both.tools, base.tools, 'the first group sets no tool list, so it allows the workspace tools');
  assert.equal(effectivePolicy(base, [{ models: [] }]).models.length, 0);
});

// @req M5-1
test('work stays on company models when the workspace or every rule group requires it', () => {
  assert.equal(effectivePolicy(base, [{ localOnly: true }]).localOnly, true);
  assert.equal(effectivePolicy(base, [{ localOnly: true }, { models: ['local'] }]).localOnly, false);
  assert.equal(effectivePolicy({ ...base, localOnly: true }, [{ localOnly: false }]).localOnly, true);
});

let service: TestService;
let admin: string, employee: string, reviewer: string;
before(async () => {
  service = await TestService.start();
  admin = await service.login('admin');
  employee = await service.login('employee');
  reviewer = await service.login('reviewer');
  await service.enableTestModel(admin);
});
after(() => service?.close());

const confirm = () => ({ reason: 'Synthetic group rules check', password: service.password });
const call = (method: string, path: string, token: string, body?: Record<string, unknown>) =>
  service.request(method, path, token, body && { ...body, ...confirm() });
async function groupWith(name: string, members: string[]) {
  const created = await call('POST', '/admin/groups', admin, { name });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  await call('POST', `/admin/groups/${created.body.id}/members`, admin, { add: members });
  return created.body.id as string;
}
const myModels = async (token: string) => (await service.request('GET', '/me', token)).body.policy.models as string[];
const chat = (token: string, model: string) =>
  service.request('POST', '/runs', token, { mode: 'chat', model, preset: 'general', input: 'Synthetic question' });

// @req M5-1 INV-09
test('a rule applies to members from their next request, is enforced at run start, and clears again', async () => {
  const group = await groupWith('No test route', ['employee']);
  assert.ok((await myModels(employee)).includes('test'));
  assert.equal((await chat(employee, 'test')).status, 200);
  const set = await call('PUT', `/admin/groups/${group}/policy`, admin, { policy: { models: ['local'] } });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.deepEqual(await myModels(employee), ['local']);
  assert.ok((await chat(employee, 'test')).status >= 400, 'a model outside the rule cannot start a run');
  assert.ok((await myModels(reviewer)).includes('test'), 'people outside the group keep the workspace policy');
  // Administrators still edit the workspace policy itself.
  assert.ok((await service.request('GET', '/policy', admin)).body.models.includes('test'));
  const events = (await service.c.store.events('demo')).filter(e => e.type === 'group.policy-changed');
  assert.deepEqual(events.at(-1)?.data.policy, { models: ['local'] });
  await call('PUT', `/admin/groups/${group}/policy`, admin, { policy: null });
  assert.ok((await myModels(employee)).includes('test'));
});

// @req M5-1 M5-3
test('only the models area sets rules, and no one widens their own access through a rule group', async () => {
  const group = await groupWith('Locked down', ['reviewer']);
  await call('PUT', `/admin/groups/${group}/policy`, admin, { policy: { models: ['local'] } });
  const areas = (token: string, userId: string, list: string[]) =>
    call('PUT', `/admin/people/${userId}/admin-areas`, token, { areas: list });
  // A people administrator can neither change the rules nor change the members of a rule group.
  await areas(admin, 'employee', ['people']);
  assert.equal((await call('PUT', `/admin/groups/${group}/policy`, employee, { policy: null })).status, 403);
  assert.equal((await call('POST', `/admin/groups/${group}/members`, employee, { remove: ['reviewer'] })).status, 403);
  // A models administrator inside the group cannot loosen it or leave it.
  await areas(admin, 'reviewer', ['models', 'people']);
  assert.equal((await call('PUT', `/admin/groups/${group}/policy`, reviewer, { policy: null })).status, 403);
  assert.equal((await call('POST', `/admin/groups/${group}/members`, reviewer, { remove: ['reviewer'] })).status, 403);
  // A models administrator outside the group may change it.
  await areas(admin, 'employee', ['models', 'people']);
  assert.equal((await call('PUT', `/admin/groups/${group}/policy`, employee, { policy: { tools: [] } })).status, 200);
  assert.equal((await call('POST', `/admin/groups/${group}/members`, employee, { remove: ['reviewer'] })).status, 200);
  await areas(admin, 'employee', []);
  await areas(admin, 'reviewer', []);
});

// @req M5-1
test('rules refuse unknown tools and presets', async () => {
  const group = await groupWith('Validation', []);
  const bad = await call('PUT', `/admin/groups/${group}/policy`, admin, { policy: { tools: ['shell.exec'] } });
  assert.equal(bad.status, 400);
});
