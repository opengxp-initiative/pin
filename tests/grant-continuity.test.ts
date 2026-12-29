import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { TestService } from './harness.ts';
import { demoScope } from '../apps/server/src/store.ts';

const folderA = 'a'.repeat(64);
const folderB = 'b'.repeat(64);
const betaPassword = randomBytes(12).toString('hex');
let service: TestService;
let employee: string, reviewer: string, betaEmployee: string;
let runId: string;

const call = (method: string, path: string, token?: string, body?: unknown) =>
  service.request(method, path, token, body);
const eventsOf = async (type: string) => (await service.c.store.events('demo')).filter(e => e.type === type);

before(async () => {
  service = await TestService.start();
  const admin = await service.login('admin');
  await service.enableTestModel(admin);
  employee = await service.login('employee');
  reviewer = await service.login('reviewer');
  await provisionBeta(admin);
  const run = (
    await call('POST', '/runs', employee, {
      mode: 'documents',
      model: 'test',
      preset: 'completeness',
      input: 'Synthetic grant continuity run',
    })
  ).body;
  runId = run.id;
});
after(() => service.close());

async function provisionBeta(admin: string) {
  const created = await call('POST', '/workspaces', admin, {
    id: 'beta',
    name: 'Beta workspace',
    adminId: 'beta-admin',
    adminName: 'Beta Administrator',
    adminPassword: betaPassword,
    reason: 'Isolated workspace for grant tests',
    password: service.password,
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const scope = await service.c.store.requireScope('beta');
  const user = service.c.auth.newHuman(
    { id: 'beta-employee', name: 'Beta Employee', role: 'employee', password: betaPassword },
    scope,
  );
  await service.c.store.put('user', user, scope);
  betaEmployee = await service.login('beta-employee', betaPassword);
}

async function pair(token = employee, name = 'Synthetic Mac') {
  return (await call('POST', '/devices', token, { name })).body as { id: string; token: string };
}
async function grant(device: { id: string; token: string }, folderFingerprint?: string) {
  const response = await call('POST', `/devices/${device.id}/grants`, device.token, {
    label: 'folder',
    folderFingerprint,
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body as { id: string; expiresAt: number };
}
async function approvedProposal(device: { id: string; token: string }, grantId: string, destination = 'out.md') {
  const source = await call('POST', `/runs/${runId}/sources`, device.token, {
    name: 'a.txt',
    relativePath: 'a.txt',
    text: 'Purpose: synthetic',
    deviceId: device.id,
    grantId,
  });
  assert.equal(source.status, 200, JSON.stringify(source.body));
  const created = await call('POST', `/runs/${runId}/proposals`, employee, {
    kind: 'document',
    content: `# Synthetic draft ${destination}`,
    destination,
    sourceIds: [source.body.id],
    deviceId: device.id,
    grantId,
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const proposal = created.body;
  const decision = await call('POST', `/proposals/${proposal.id}/decision`, reviewer, {
    decision: 'approve',
    digest: proposal.digest,
    destination: proposal.destination,
    reason: 'Reviewed synthetic draft',
    password: service.password,
    approvalMeaning: 'Reviewed exact content',
  });
  assert.equal(decision.status, 200, JSON.stringify(decision.body));
  return proposal as { id: string; digest: string };
}
const stored = (id: string) => service.c.store.get('grant', id, demoScope);

// @req INV-05
test('a paired device renews its own valid grant, within a maximum lifetime, and the Trail records it', async () => {
  const device = await pair();
  const g = await grant(device, folderA);
  const renewed = await call('POST', `/devices/${device.id}/grants/${g.id}/renew`, device.token);
  assert.equal(renewed.status, 200, JSON.stringify(renewed.body));
  assert.ok(renewed.body.expiresAt > g.expiresAt);
  const events = await eventsOf('grant.renewed');
  assert.ok(events.some(e => e.data.grantId === g.id && e.data.expiresAt === renewed.body.expiresAt));

  const old = { ...(await stored(g.id))!, createdAt: Date.now() - 8 * 3600000 + 60000, expiresAt: Date.now() + 60000 };
  await service.c.store.put('grant', old, demoScope);
  const capped = await call('POST', `/devices/${device.id}/grants/${g.id}/renew`, device.token);
  assert.equal(capped.status, 409);
  assert.match(capped.body.error ?? capped.body.message, /maximum lifetime/);
});

// @req INV-05 M3-1
test('renewal needs the grant device, a live grant and the same user and workspace', async () => {
  const device = await pair();
  const g = await grant(device, folderA);
  const path = `/devices/${device.id}/grants/${g.id}/renew`;
  assert.equal((await call('POST', path, employee)).status, 403, 'a user session is not the device');
  const sibling = await pair();
  assert.equal((await call('POST', path, sibling.token)).status, 403, 'another device of the same user');
  const reviewerDevice = await pair(reviewer, 'Reviewer Mac');
  assert.equal((await call('POST', path, reviewerDevice.token)).status, 403, 'another user');
  assert.equal((await call('POST', path, (await pair(betaEmployee)).token)).status, 403, 'another workspace');
  assert.equal((await call('POST', path, undefined)).status, 401);

  await service.c.store.put('grant', { ...(await stored(g.id))!, expiresAt: Date.now() - 1 }, demoScope);
  assert.equal((await call('POST', path, device.token)).status, 403, 'expired');
  const second = await grant(device, folderA);
  assert.equal((await call('DELETE', `/devices/${device.id}/grants/${second.id}`, device.token)).status, 200);
  assert.equal(
    (await call('POST', `/devices/${device.id}/grants/${second.id}/renew`, device.token)).status,
    403,
    'revoked',
  );
});

// @req INV-05 M3-1
test('only still-valid grants of the calling device are found by folder fingerprint', async () => {
  const device = await pair();
  const live = await grant(device, folderA);
  const revoked = await grant(device, folderA);
  await grant(device, folderB);
  await call('DELETE', `/devices/${device.id}/grants/${revoked.id}`, device.token);
  const found = await call('GET', `/devices/${device.id}/grants?folder=${folderA}`, device.token);
  assert.deepEqual(
    found.body.map((g: any) => g.id),
    [live.id],
  );
  assert.equal((await call('GET', `/devices/${device.id}/grants?folder=${folderA}`, employee)).status, 403);
  assert.equal((await call('GET', `/devices/${device.id}/grants?folder=${folderA}`, (await pair()).token)).status, 403);
  assert.equal((await call('GET', `/devices/${device.id}/grants?folder=nope`, device.token)).status, 400);
});

// @req INV-05
test('an approved draft re-binds to a new grant of the same folder identity without re-approval', async () => {
  const device = await pair();
  const first = await grant(device, folderA);
  const proposal = await approvedProposal(device, first.id, 'same-folder.md');
  await call('DELETE', `/devices/${device.id}/grants/${first.id}`, device.token); // as after sign-out and restart
  const second = await grant(device, folderA);

  const rebound = await call('POST', `/proposals/${proposal.id}/rebind`, device.token, { grantId: second.id });
  assert.equal(rebound.status, 200, JSON.stringify(rebound.body));
  assert.equal(rebound.body.grantId, second.id);
  assert.equal(rebound.body.status, 'approved');
  assert.equal(rebound.body.digest, proposal.digest);
  const events = (await service.c.store.events('demo', runId)).filter(e => e.type === 'proposal.rebound');
  const event = events.find(e => e.data.proposalId === proposal.id)!;
  assert.equal(event.data.fromGrantId, first.id);
  assert.equal(event.data.toGrantId, second.id);

  const execute = await call('POST', `/proposals/${proposal.id}/execute`, device.token, {});
  assert.equal(execute.status, 200, JSON.stringify(execute.body));
  assert.equal(execute.body.proposal.grantId, second.id);
  const again = await call('POST', `/proposals/${proposal.id}/rebind`, device.token, { grantId: second.id });
  assert.equal(again.status, 409, 'a proposal that is executing cannot be re-bound');
});

// @req INV-05 M3-1 M2-3
test('re-binding is refused for another folder, grant, device, user or workspace', async () => {
  const device = await pair();
  const first = await grant(device, folderA);
  const proposal = await approvedProposal(device, first.id, 'refused.md');
  const path = `/proposals/${proposal.id}/rebind`;
  const rebind = (token: string, grantId: string) => call('POST', path, token, { grantId });

  const other = await grant(device, folderB);
  const changed = await rebind(device.token, other.id);
  assert.equal(changed.status, 409);
  assert.match(changed.body.error ?? changed.body.message, /request a new review/);
  const unproven = await grant(device);
  assert.equal((await rebind(device.token, unproven.id)).status, 409, 'a grant without folder identity');

  const same = await grant(device, folderA);
  assert.equal((await rebind(employee, same.id)).status, 403, 'a user session is not the device');
  const sibling = await pair();
  const siblingGrant = await grant(sibling, folderA);
  assert.equal((await rebind(sibling.token, siblingGrant.id)).status, 403, 'another device of the user');
  assert.equal((await rebind(device.token, siblingGrant.id)).status, 403, 'a grant of another device');
  assert.equal((await rebind((await pair(reviewer)).token, same.id)).status, 403, 'another user');
  assert.equal((await rebind((await pair(betaEmployee)).token, same.id)).status, 404, 'another workspace');
  await call('DELETE', `/devices/${device.id}/grants/${same.id}`, device.token);
  assert.equal((await rebind(device.token, same.id)).status, 403, 'a revoked grant');
  assert.equal((await service.c.store.get('proposal', proposal.id, demoScope))!.grantId, first.id);
});

// @req M2-3 INV-05
test('a changed folder needs a new review: the same content becomes a new revision and the old one stops', async () => {
  const device = await pair();
  const first = await grant(device, folderA);
  const proposal = await approvedProposal(device, first.id, 'revise.md');
  const moved = await grant(device, folderB);
  const body = { deviceId: device.id, grantId: moved.id, destinationDigest: null, destinationContent: null };

  assert.equal((await call('POST', `/proposals/${proposal.id}/revise`, reviewer, body)).status, 403);
  assert.equal((await call('POST', `/proposals/${proposal.id}/revise`, betaEmployee, body)).status, 404);
  const revised = await call('POST', `/proposals/${proposal.id}/revise`, employee, body);
  assert.equal(revised.status, 200, JSON.stringify(revised.body));
  assert.equal(revised.body.status, 'pending');
  assert.equal(revised.body.grantId, moved.id);
  assert.equal(revised.body.revisionOf, proposal.id);
  assert.ok(revised.body.content.endsWith('\n\n# Synthetic draft revise.md'), 'watermarked once');
  assert.equal(revised.body.content.split('pin:').length, 2);
  assert.equal(revised.body.digest, proposal.digest);

  const old = (await call('GET', `/proposals/${proposal.id}`, employee)).body;
  assert.equal(old.status, 'superseded');
  assert.equal((await call('POST', `/proposals/${proposal.id}/execute`, device.token, {})).status, 409);
  const types = (await service.c.store.events('demo', runId)).map(e => e.type);
  assert.ok(types.includes('proposal.superseded'));
  assert.equal((await call('POST', `/proposals/${proposal.id}/revise`, employee, body)).status, 409);
});

// @req INV-01
test('only the owner lists the approved drafts that are waiting on a device', async () => {
  const device = await pair();
  const g = await grant(device, folderA);
  const proposal = await approvedProposal(device, g.id, 'waiting.md');
  const waiting = await call('GET', `/devices/${device.id}/pending-writes`, employee);
  assert.deepEqual(
    waiting.body.map((p: any) => p.id),
    [proposal.id],
  );
  assert.equal((await call('GET', `/devices/${device.id}/pending-writes`, reviewer)).status, 403);
  assert.equal((await call('GET', `/devices/${device.id}/pending-writes`, betaEmployee)).status, 403);
  assert.equal((await call('GET', `/devices/${device.id}`, employee)).body.name, 'Synthetic Mac');
  assert.equal((await call('GET', `/devices/${device.id}`, reviewer)).status, 403);
});
