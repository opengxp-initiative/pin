import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Sso } from './oidc-support.ts';
import { demoScope } from '../apps/server/src/store.ts';

let sso: Sso;
let admin: string;
const tenantA = '11111111-1111-4111-8111-111111111111';
const tenantB = '22222222-2222-4222-8222-222222222222';

before(async () => {
  sso = await Sso.start();
  admin = await sso.service.login('admin');
  for (const id of ['employee', 'reviewer'])
    assert.equal(
      (await sso.admin(admin, 'PUT', `/identity/users/${id}/email`, { email: `${id}@corp.example` })).status,
      200,
    );
  assert.equal((await sso.setProvider(admin)).status, 200);
});
after(() => sso.close());

const me = (token: string) => sso.service.request('GET', '/me', token);
const refused = (r: Awaited<ReturnType<Sso['login']>>) => r.landing.params.get('error') ?? '';
const events = async (type: string) => (await sso.service.c.store.events('demo')).filter(e => e.type === type);

// @req FR-01
test('invite-only: a verified email links an existing user once, then only (issuer, sub) identifies them', async () => {
  const first = await sso.login({ sub: 'emp-1', email: 'employee@corp.example', name: 'Emma' });
  assert.equal(first.status, 200, JSON.stringify(first));
  assert.equal(first.body.actor.id, 'employee');
  const profile = (await me(first.body.token)).body;
  assert.equal(profile.actor.sessionMethod, 'oidc');
  assert.equal(profile.actor.sessionProvider, 'idp');
  assert.equal(profile.signIn.confirmWith[0].id, 'idp');
  // The stable subject now identifies the person, even if the IdP changes the email.
  const renamed = await sso.login({ sub: 'emp-1', email: 'someone.else@elsewhere.example' });
  assert.equal(renamed.body.actor.id, 'employee');
  // A different subject presenting the same email is a different person and gets no access.
  const impostor = await sso.login({ sub: 'emp-2', email: 'employee@corp.example' });
  assert.match(refused(impostor), /No Pin account is linked/);
  assert.equal(impostor.status, 0);
  assert.ok((await events('identity.linked')).some(e => e.data.sub === 'emp-1'));
});

// @req FR-01
test('invite-only refuses unknown and unverified emails', async () => {
  assert.match(refused(await sso.login({ sub: 'nobody', email: 'nobody@corp.example' })), /No Pin account/);
  const unverified = await sso.login({ sub: 'rev-x', email: 'reviewer@corp.example', emailVerified: false });
  assert.match(refused(unverified), /No Pin account/);
});

// @req FR-01
test('an invitation links an account without a matching email, once', async () => {
  const user = sso.service.c.auth.newHuman(
    { id: 'invitee', name: 'Invitee', role: 'employee', password: 'x'.repeat(20) },
    demoScope,
  );
  await sso.service.c.store.put('user', user, demoScope);
  const invite = await sso.admin(admin, 'POST', '/identity/invites', { userId: 'invitee' });
  assert.equal(invite.status, 200);
  const joined = await sso.login({ sub: 'inv-1', email: 'unrelated@other.example' }, { invite: invite.body.token });
  assert.equal(joined.body.actor.id, 'invitee');
  const reused = await sso.login({ sub: 'inv-2', email: 'unrelated2@other.example' }, { invite: invite.body.token });
  assert.match(refused(reused), /Invitation is invalid/);
  assert.equal(JSON.stringify(await events('identity.invited')).includes(invite.body.token), false);
});

// @req FR-01
test('JIT provisioning is limited to verified email domains and starts as employee', async () => {
  await sso.setProvider(admin, { id: 'jit', provisioning: 'jit', allowedDomains: ['corp.example'] });
  const jane = await sso.login({ sub: 'jit-1', email: 'jane@corp.example', name: 'Jane' }, { provider: 'jit' });
  assert.equal(jane.status, 200, JSON.stringify(jane));
  assert.equal(jane.body.actor.role, 'employee');
  assert.match(jane.body.actor.id, /^sso-/);
  const outsider = await sso.login({ sub: 'jit-2', email: 'mallory@evil.example' }, { provider: 'jit' });
  assert.match(refused(outsider), /domain is not permitted/);
  const unverified = await sso.login(
    { sub: 'jit-3', email: 'eve@corp.example', emailVerified: false },
    { provider: 'jit' },
  );
  assert.match(refused(unverified), /domain is not permitted/);
  const created = (await events('identity.provisioned')).find(e => e.data.sub === 'jit-1');
  assert.ok(created);
  assert.equal(
    (await sso.admin(admin, 'POST', '/identity/providers', sso.provider({ id: 'jit2', provisioning: 'jit' }))).status,
    400,
  );
});

// @req FR-01 INV-01
test('a wrong issuer, audience, nonce or an expired ID token is refused, and so is a replayed state', async () => {
  for (const [persona, label] of [
    [{ sub: 'emp-1', iss: 'http://evil.example' }, 'issuer'],
    [{ sub: 'emp-1', aud: 'someone-else' }, 'audience'],
    [{ sub: 'emp-1', nonce: 'forged-nonce' }, 'nonce'],
    [{ sub: 'emp-1', expiresIn: -60 }, 'expiry'],
  ] as const) {
    const result = await sso.login(persona);
    assert.match(refused(result), /refused by the identity provider or failed validation/, label);
    assert.equal(result.status, 0, label);
  }
  const ok = await sso.browse('/auth/oidc/start', { sub: 'emp-1' }, { provider: 'idp' });
  assert.ok(ok.params.get('code'));
  // Replay the very same callback: the state was spent.
  const callback = new URL((sso.idp.requests.at(-1) as URLSearchParams).get('redirect_uri')!);
  callback.searchParams.set('state', sso.idp.requests.at(-1)!.get('state')!);
  callback.searchParams.set('code', 'code-1');
  const replay = await sso.service.app.inject({ method: 'GET', url: callback.pathname + callback.search });
  assert.equal(replay.statusCode, 400);
  const forged = await sso.service.app.inject({ method: 'GET', url: '/api/v1/auth/oidc/callback?code=x&state=forged' });
  assert.equal(forged.statusCode, 400);
});

// @req FR-01
test('the authorization request carries PKCE, state and nonce, and the IdP denying access ends the login', async () => {
  await sso.login({ sub: 'emp-1' });
  const q = sso.idp.requests.at(-1)!;
  assert.equal(q.get('code_challenge_method'), 'S256');
  assert.ok(q.get('state') && q.get('nonce') && q.get('code_challenge'));
  assert.equal(q.get('prompt'), null);
  const denied = await sso.login({ sub: 'emp-1', deny: true });
  assert.match(refused(denied), /refused by the identity provider/);
  const user = { ...(await sso.service.c.store.get('user', 'employee', demoScope))!, active: false };
  await sso.service.c.store.put('user', user, demoScope);
  assert.match(refused(await sso.login({ sub: 'emp-1' })), /deactivated/);
  await sso.service.c.store.put('user', { ...user, active: true }, demoScope);
});

// @req FR-01
test('Microsoft Entra: single tenant by default; multi-tenant only with an explicit allow-list of tenant IDs', async () => {
  const entra = (extra: Record<string, unknown>) =>
    sso.admin(admin, 'POST', '/identity/providers', {
      id: 'entra',
      name: 'Microsoft',
      preset: 'entra',
      clientId: 'pin-test-client',
      credentialRef: 'mock',
      ...extra,
    });
  assert.equal((await entra({ tenant: 'common' })).status, 400);
  assert.equal((await entra({ tenant: 'organizations' })).status, 400);
  assert.equal((await entra({ tenant: 'consumers', allowedTenants: [tenantA] })).status, 400);
  assert.equal((await entra({ tenant: tenantA, allowedTenants: [tenantB] })).status, 400);
  assert.equal((await entra({ tenant: tenantA })).status, 200);
  const ok = await sso.login(
    { sub: 'ent-1', email: 'reviewer@corp.example', extra: { tid: tenantA } },
    { provider: 'entra' },
  );
  assert.equal(ok.body.actor.id, 'reviewer', JSON.stringify(ok));
  const wrongTenant = await sso.login(
    { sub: 'ent-2', email: 'x@corp.example', extra: { tid: tenantB } },
    { provider: 'entra' },
  );
  assert.match(refused(wrongTenant), /Tenant is not permitted/);
  assert.equal(
    (
      await sso.admin(admin, 'PUT', '/identity/providers/entra', {
        id: 'entra',
        name: 'Microsoft',
        preset: 'entra',
        clientId: 'pin-test-client',
        credentialRef: 'mock',
        tenant: 'organizations',
        allowedTenants: [tenantA, tenantB],
      })
    ).status,
    200,
  );
  const multi = await sso.login(
    { sub: 'ent-9', email: 'employee@corp.example', extra: { tid: tenantB } },
    { provider: 'entra', tenant: tenantB },
  );
  assert.equal(multi.body.actor.id, 'employee', JSON.stringify(multi));
  const notListed = await sso.browse(
    '/auth/oidc/start',
    { sub: 'e' },
    { provider: 'entra', tenant: '33333333-3333-4333-8333-333333333333' },
  );
  assert.equal(notListed.status, 403);
});

// @req FR-01
test('Google: the Workspace domain claim must match the configured hd', async () => {
  const body = {
    id: 'google',
    name: 'Google',
    preset: 'google',
    clientId: 'pin-test-client',
    credentialRef: 'mock',
    hd: 'corp.example',
    provisioning: 'jit',
  };
  assert.equal((await sso.admin(admin, 'POST', '/identity/providers', body)).status, 200);
  const ok = await sso.login(
    { sub: 'g-1', email: 'gina@corp.example', extra: { hd: 'corp.example' } },
    { provider: 'google' },
  );
  assert.equal(ok.status, 200, JSON.stringify(ok));
  const other = await sso.login({ sub: 'g-2', email: 'gus@gmail.com' }, { provider: 'google' });
  assert.match(refused(other), /outside the permitted Google domain/);
  const wrong = await sso.login(
    { sub: 'g-3', email: 'x@corp.example', extra: { hd: 'evil.example' } },
    { provider: 'google' },
  );
  assert.match(refused(wrong), /outside the permitted Google domain/);
  assert.equal(sso.idp.requests.at(-1)!.get('hd'), 'corp.example');
});

// @req FR-01 INV-01
test('group mapping grants only the roles an admin pre-configured', async () => {
  const groupRoles = { 'pin-reviewers': 'reviewer', 'pin-legal': 'legal' };
  assert.equal(
    (
      await sso.setProvider(admin, {
        id: 'groups',
        provisioning: 'jit',
        allowedDomains: ['corp.example'],
        groupRoles,
        groupClaim: 'roles',
      })
    ).status,
    200,
  );
  assert.equal((await sso.setProvider(admin, { id: 'bad', groupRoles: { x: 'superuser' } })).status, 400);
  const claims = { roles: ['pin-reviewers', 'pin-legal', 'admin', 'pin-admins', 'privacy'] };
  const r = await sso.login({ sub: 'grp-1', email: 'grace@corp.example', extra: claims }, { provider: 'groups' });
  assert.equal(r.status, 200, JSON.stringify(r));
  const actor = (await me(r.body.token)).body.actor;
  assert.equal(actor.role, 'reviewer');
  assert.deepEqual(actor.roles, ['legal']);
  assert.ok(!actor.scopes.includes('admin:keys'));
  // The IdP also takes roles away again.
  const demoted = await sso.login({ sub: 'grp-1', extra: { roles: [] } }, { provider: 'groups' });
  const after = (await me(demoted.body.token)).body.actor;
  assert.equal(after.role, 'employee');
  assert.deepEqual(after.roles, []);
  assert.ok((await events('identity.roles-synced')).length >= 2);
});

// @req FR-01
test('password sign-in can be turned off for everyone except the break-glass administrator', async () => {
  const set = (body: Record<string, unknown>) =>
    sso.admin(admin, 'PUT', '/identity/settings', { version: 0, stepUpRequireMfa: false, ...body });
  assert.equal((await set({ allowPassword: false, breakGlassAdminId: null })).status, 409);
  assert.equal((await set({ allowPassword: false, breakGlassAdminId: 'employee' })).status, 409);
  const noProof = await sso.service.request('PUT', '/identity/settings', admin, {
    version: 0,
    allowPassword: false,
    breakGlassAdminId: 'admin',
    stepUpRequireMfa: false,
    reason: 'Switch to SSO',
  });
  assert.equal(noProof.status, 400);
  assert.equal(
    (
      await sso.service.request('PUT', '/identity/settings', await sso.service.login('employee'), {
        version: 0,
        allowPassword: false,
        breakGlassAdminId: 'admin',
        stepUpRequireMfa: false,
        reason: 'x',
        password: sso.password,
      })
    ).status,
    403,
  );
  const changed = await set({ allowPassword: false, breakGlassAdminId: 'admin' });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  const login = (user: string) =>
    sso.service.request('POST', '/auth/login', undefined, { username: user, password: sso.password });
  assert.equal((await login('employee')).status, 403);
  assert.equal((await login('reviewer')).status, 403);
  assert.equal((await login('admin')).status, 200);
  const providers = (await sso.service.request('GET', '/auth/providers')).body;
  assert.equal(providers.passwordSignIn, false);
  // Password confirmation is closed to everyone but the break-glass account too.
  const sessions = await sso.login({ sub: 'emp-1' });
  const attempt = await sso.service.request('PUT', '/users/reviewer/roles', sessions.body.token, {
    roles: [],
    reason: 'try',
    password: sso.password,
  });
  assert.equal(attempt.status, 403);
  const trail = (await events('identity.settings-changed')).at(-1)!;
  assert.equal(trail.data.settings.allowPassword, false);
  assert.equal(trail.data.reason, 'Synthetic identity setup');
  // The last way in cannot be disabled.
  for (const id of ['jit', 'entra', 'google', 'groups'])
    assert.equal(
      (await sso.admin(await sso.service.login('admin'), 'DELETE', `/identity/providers/${id}`)).status,
      200,
    );
  const last = await sso.admin(await sso.service.login('admin'), 'DELETE', '/identity/providers/idp');
  assert.equal(last.status, 409);
  assert.equal(
    await sso.service.c.store.get('identity-settings', 'identity', demoScope).then(s => s?.allowPassword),
    false,
  );
});

// @req FR-01 M5-1 INV-08
test('provider administration needs an admin, a reason and fresh authentication, and never stores the secret', async () => {
  const adminToken = await sso.service.login('admin');
  const employee = await sso.service.request(
    'GET',
    '/identity/providers',
    (await sso.login({ sub: 'emp-1' })).body.token,
  );
  assert.equal(employee.status, 403);
  const listed = await sso.service.request('GET', '/identity/providers', adminToken);
  assert.equal(listed.status, 200);
  assert.equal(JSON.stringify(listed.body).includes('mock-client-secret'), false);
  assert.equal(JSON.stringify(await sso.service.c.store.list('idp', demoScope)).includes('mock-client-secret'), false);
  const bare = await sso.service.request('POST', '/identity/providers', adminToken, sso.provider({ id: 'noreason' }));
  assert.equal(bare.status, 400);
  const saved = (await events('identity.provider-saved')).find(e => e.data.provider.id === 'entra');
  assert.ok(saved?.data.reason);
});

// @req FR-01 M3-3
test('sign-out ends the Pin session', async () => {
  const session = (await sso.login({ sub: 'emp-1' })).body.token;
  assert.equal((await me(session)).status, 200);
  assert.equal((await sso.service.request('POST', '/auth/logout', session)).status, 200);
  assert.equal((await me(session)).status, 401);
});
