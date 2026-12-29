import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Sso, pkce } from './oidc-support.ts';

let sso: Sso;
let admin: string;
const persona = { sub: 'emp-1', email: 'employee@corp.example' };

before(async () => {
  sso = await Sso.start();
  admin = await sso.service.login('admin');
  await sso.admin(admin, 'PUT', '/identity/users/employee/email', { email: 'employee@corp.example' });
  assert.equal((await sso.setProvider(admin)).status, 200);
});
after(() => sso.close());

const redeem = (code: string | null, verifier: string) =>
  sso.service.request('POST', '/auth/oidc/redeem', undefined, { code, verifier });
const signIn = () => sso.browse('/auth/oidc/start', persona, { provider: 'idp' });

// @req FR-01
test('the desktop callback hands one code to the pin:// scheme, never a session', async () => {
  const landing = await signIn();
  assert.match(landing.location, /^pin:\/\/auth\/callback\?code=/);
  assert.equal(landing.params.get('flow'), 'login');
  assert.ok(!landing.location.includes('token'));
  assert.equal((await sso.redeem(landing)).status, 200);
});

// @req FR-01
test('the code cannot be redeemed without the verifier that matches the app’s challenge', async () => {
  const landing = await signIn();
  const code = landing.params.get('code');
  assert.equal((await redeem(code, pkce().verifier)).status, 401);
  // The wrong guess burned the code: even the right verifier cannot use it now.
  assert.equal((await redeem(code, landing.verifier)).status, 401);
  assert.equal((await redeem(code, 'short')).status, 400);
});

// @req FR-01
test('the code is single-use', async () => {
  const landing = await signIn();
  const first = await sso.redeem(landing);
  assert.equal(first.status, 200);
  assert.equal(first.body.actor.id, 'employee');
  assert.equal((await sso.redeem(landing)).status, 401);
  assert.equal((await redeem('x'.repeat(43), landing.verifier)).status, 401);
});

// @req FR-01
test('the code expires', async () => {
  const landing = await signIn();
  await sso.service.c.store.pool.query(
    `UPDATE records SET data = jsonb_set(data,'{expiresAt}', '1') WHERE kind='oidc-code' AND data->>'status'='pending'`,
  );
  assert.equal((await sso.redeem(landing)).status, 401);
});

// @req FR-01
test('a failed desktop sign-in returns an error to the app, not a code', async () => {
  const landing = await sso.browse('/auth/oidc/start', { sub: 'stranger', email: 'x@y.example' }, { provider: 'idp' });
  assert.match(landing.location, /^pin:\/\/auth\/callback\?error=/);
  assert.equal(landing.params.get('code'), null);
});

// @req FR-01
test('the web client returns to its own origin with a code, and popups are flagged', async () => {
  const landing = await sso.browse('/auth/oidc/start', persona, { provider: 'idp', client: 'web', popup: '1' });
  assert.ok(landing.location.startsWith(sso.service.c.config.publicUrl + '/?'));
  assert.ok(landing.params.get('pin_code'));
  assert.equal(landing.params.get('pin_popup'), '1');
});

// @req FR-01
test('clients must supply a PKCE challenge and use a known client kind', async () => {
  const bad = (query: string) => sso.service.app.inject({ method: 'GET', url: `/api/v1/auth/oidc/start?${query}` });
  assert.equal((await bad('provider=idp&client=desktop')).statusCode, 400);
  assert.equal((await bad(`provider=idp&client=other&challenge=${pkce().challenge}`)).statusCode, 400);
  assert.equal((await bad(`provider=missing&client=desktop&challenge=${pkce().challenge}`)).statusCode, 404);
});

// @req FR-01 INV-01
test('providers and sign-ins stay inside their workspace', async () => {
  const password = 'c'.repeat(20);
  const created = await sso.service.request('POST', '/workspaces', admin, {
    id: 'beta',
    name: 'Beta',
    adminId: 'beta-admin',
    adminName: 'Beta Admin',
    adminPassword: password,
    reason: 'isolation',
    password: sso.password,
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const betaAdmin = await sso.service.login('beta-admin', password);
  const betaCall = (method: string, path: string, body: Record<string, unknown>) =>
    sso.service.request(method, path, betaAdmin, { reason: 'Synthetic identity setup', password, ...body });
  const providers = (path: string) => sso.service.request('GET', path);
  assert.equal((await providers('/auth/providers?workspace=demo')).body.providers.length, 1);
  assert.deepEqual((await providers('/auth/providers?workspace=beta')).body.providers, []);
  assert.deepEqual((await providers('/auth/providers?workspace=nowhere')).body.providers, []);
  assert.deepEqual((await sso.service.request('GET', '/identity/providers', betaAdmin)).body, []);
  // Beta's admin cannot reach or change the demo provider.
  const edit = await betaCall('PUT', '/identity/providers/idp', { ...sso.provider(), name: 'Hijack' });
  assert.equal(edit.status, 404);
  const start = new URLSearchParams({
    provider: 'idp',
    workspace: 'beta',
    client: 'desktop',
    challenge: pkce().challenge,
  });
  assert.equal(
    (await sso.service.app.inject({ method: 'GET', url: `/api/v1/auth/oidc/start?${start}` })).statusCode,
    404,
  );
  // The same person at a provider with the same configuration in beta has no account there.
  assert.equal((await betaCall('POST', '/identity/providers', sso.provider())).status, 200);
  const landing = await sso.browse('/auth/oidc/start', persona, { provider: 'idp', workspace: 'beta' });
  assert.match(landing.params.get('error') ?? '', /No Pin account/);
  assert.equal((await sso.service.request('GET', '/identity/providers', admin)).body.length, 1);
});
