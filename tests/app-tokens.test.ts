import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { TestService } from './harness.ts';
import { demoScope, digest } from '../apps/server/src/store.ts';

const service = await TestService.start();
after(() => service.close());
const admin = await service.login('admin');
const employee = await service.login('employee');
const betaPassword = randomBytes(20).toString('hex');
let beta: string;
before(async () => {
  const result = await service.request('POST', '/workspaces', admin, {
    id: 'beta',
    name: 'Beta',
    adminId: 'beta-admin',
    adminName: 'Beta Admin',
    adminPassword: betaPassword,
    reason: 'Synthetic exchange test',
    password: service.password,
  });
  assert.equal(result.status, 200);
  beta = await service.login('beta-admin', betaPassword);
});
async function client(token = admin, password = service.password) {
  const result = await service.request('POST', '/api-keys', token, {
    name: 'Synthetic client',
    scopes: ['runs:read', 'runs:write'],
    reason: 'Synthetic integration',
    password,
  });
  assert.equal(result.status, 200);
  return result.body;
}
const credentials = { grant_type: 'client_credentials', scope: 'runs:read' };
const issue = (key: string, body: Record<string, unknown> = credentials) =>
  service.request('POST', '/auth/token', key, body);
const revoke = (key: string, token: string) => service.request('POST', '/auth/revoke', key, { token });
const me = (token: string) => service.request('GET', '/me', token);

// @req M4-4 INV-01
test('a short-lived client token cannot reissue, broaden authority or outlive revocation', async () => {
  const app = await client();
  const other = await client();
  const issued = await issue(app.token);
  assert.equal(issued.status, 200);
  const { access_token, expires_in } = issued.body;
  assert(expires_in > 0 && expires_in <= 300);
  const standing = await service.c.store.get('credential', digest(app.token), demoScope);
  const overview = await service.request('GET', '/admin/access', admin);
  assert.equal(overview.body.apiKeys.find((k: { id: string }) => k.id === app.actor.id).expiresAt, standing?.expiresAt);
  const profile = await me(access_token);
  assert.equal(profile.body.actor.id, app.actor.id);
  assert.deepEqual(profile.body.actor.scopes, ['runs:read']);
  assert.equal((await issue(access_token)).status, 401);
  assert.equal((await issue(admin)).status, 401);
  assert.equal((await issue(app.token, { ...credentials, scope: 'runs:read gates:decide' })).status, 400);
  assert.equal((await issue(app.token, { ...credentials, scope: 'sources:write' })).status, 400);
  assert.equal((await revoke(other.token, access_token)).status, 200);
  assert.equal((await me(access_token)).status, 200);
  assert.equal((await revoke(app.token, access_token)).status, 200);
  assert.equal((await revoke(app.token, access_token)).status, 200);
  assert.equal((await me(access_token)).status, 401);
  const events = await service.c.store.events('demo');
  assert.equal(events.filter(e => e.type === 'app-token.revoked').length, 1);
  assert(events.some(e => e.type === 'app-token.issued'));
  for (const secret of [app.token, access_token, digest(access_token)])
    assert(!JSON.stringify(events).includes(secret));
  const second = await issue(app.token);
  const key = await service.c.store.get('credential', digest(app.token), demoScope);
  await service.c.store.put('credential', { ...key, revoked: true }, demoScope);
  assert.equal((await me(second.body.access_token)).status, 403);
  assert.equal((await issue(app.token)).status, 401);
});

// @req M4-4 INV-01
test('a delegated subject is usable only with its client and current workspace and scopes', async () => {
  const app = await client();
  const other = await client();
  const foreign = await client(beta, betaPassword);
  const grant = await service.request('POST', '/delegations', employee, {
    clientId: app.actor.id,
    scopes: ['runs:read'],
    purpose: 'Synthetic exchange',
  });
  assert.equal(grant.status, 200);
  const body = {
    grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
    scope: 'runs:read',
    subject_token: grant.body.token,
    subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
  };
  for (const wrong of [other, foreign]) assert.equal((await issue(wrong.token, body)).status, 400);
  assert.equal((await issue(app.token, { ...body, scope: 'runs:write' })).status, 400);
  assert.equal((await issue(app.token, { ...body, subject_token: employee })).status, 400);
  const result = await issue(app.token, body);
  assert.equal(result.status, 200);
  const token = result.body.access_token;
  const owner = (await me(token)).body.actor;
  assert.equal(owner.id, 'employee');
  assert.equal(owner.clientId, app.actor.id);
  assert.equal(owner.delegationId, grant.body.id);
  assert.equal((await issue(app.token, { ...body, subject_token: token })).status, 400);
  await service.request('DELETE', '/delegations/' + grant.body.id, employee);
  assert.equal((await me(token)).status, 403);
  assert.equal((await issue(app.token, body)).status, 400);
});

// @req M4-4
test('Basic client authentication accepts a single unambiguous form and forbids caching', async () => {
  const app = await client();
  const send = (id: string, extra = '') =>
    service.app.inject({
      method: 'POST',
      url: '/api/v1/auth/token',
      headers: {
        authorization: 'Basic ' + Buffer.from(id + ':' + app.token).toString('base64'),
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams(credentials).toString() + extra,
    });
  const ok = await send(app.actor.id);
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.headers['cache-control'], 'no-store');
  assert.equal((await send('another')).statusCode, 401);
  assert.equal((await send(app.actor.id, '&scope=runs:write')).statusCode, 400);
});

// @req M4-4 INV-01 FR-23
test('bounded cleanup removes only expired derived credentials, never standing keys, live tokens or held rows', async () => {
  const app = await client();
  const issued = await issue(app.token);
  const token = digest(issued.body.access_token);
  const store = service.c.store;
  const live = await store.get('credential', token, demoScope);
  assert(live?.issuanceId);
  const expired = { ...live, id: digest('synthetic-expired'), expiresAt: Date.now() - 1000 };
  await store.put('credential', expired, demoScope);
  const standalone = { ...expired, id: digest('unrelated'), issuerKeyId: undefined };
  await store.put('credential', standalone, demoScope);
  const sweep = async (tenant: string) =>
    (await store.pool.query('SELECT pin_expire_app_tokens($1,$2) AS removed', [demoScope.workspace, tenant])).rows[0]
      .removed;
  assert.equal(await sweep('different'), 0);
  const hold = {
    id: 'synthetic-credential-hold',
    workspace: 'demo',
    reason: 'Synthetic identity investigation',
    setAt: new Date().toISOString(),
    setBy: 'legal',
    active: true,
    scope: { type: 'user', id: live.actorId },
  };
  await store.put('legal-hold', hold, demoScope);
  assert.equal(await sweep(demoScope.tenant), 0);
  await store.put('legal-hold', { ...hold, active: false }, demoScope);
  const removed = await Promise.all([sweep(demoScope.tenant), sweep(demoScope.tenant)]);
  assert.equal(removed[0] + removed[1], 1);
  assert.ok(!(await store.get('credential', expired.id, demoScope)));
  assert.ok(await store.get('credential', standalone.id, demoScope));
  assert.equal((await me(issued.body.access_token)).status, 200);
  assert.equal((await issue(app.token)).status, 200);
});
