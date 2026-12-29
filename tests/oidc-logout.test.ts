import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPair } from 'jose';
import { Sso } from './oidc-support.ts';
import { demoScope } from '../apps/server/src/store.ts';

let sso: Sso;
let admin: string;
const endpoint = '/api/v1/auth/oidc/backchannel-logout/demo/idp';

before(async () => {
  sso = await Sso.start();
  admin = await sso.service.login('admin');
  for (const id of ['employee', 'reviewer'])
    await sso.admin(admin, 'PUT', `/identity/users/${id}/email`, { email: `${id}@corp.example` });
  assert.equal((await sso.setProvider(admin)).status, 200);
});
after(() => sso.close());

const alive = async (token: string) => (await sso.service.request('GET', '/me', token)).status === 200;
const signIn = async (sub: string, email: string, sid?: string) => {
  const login = await sso.login({ sub, email, extra: sid ? { sid } : {} });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  return login.body.token as string;
};
async function post(token: string | undefined, url = endpoint) {
  const response = await sso.service.app.inject({
    method: 'POST',
    url,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: token === undefined ? '' : new URLSearchParams({ logout_token: token }).toString(),
  });
  return { status: response.statusCode, body: response.json() };
}

// @req FR-02 M3-3
test('a logout token with sid ends exactly that sign-in, once; a replay is refused', async () => {
  const first = await signIn('emp-1', 'employee@corp.example', 'sid-1');
  const second = await signIn('emp-1', 'employee@corp.example', 'sid-2');
  const other = await signIn('rev-1', 'reviewer@corp.example', 'sid-3');
  const token = await sso.idp.logoutToken('/oidc', { sid: 'sid-1', sub: 'emp-1' });
  assert.deepEqual(await post(token), { status: 200, body: {} });
  assert.equal(await alive(first), false);
  assert.equal(await alive(second), true);
  assert.equal(await alive(other), true);
  const replay = await post(token);
  assert.equal(replay.status, 400);
  assert.equal(replay.body.error, 'invalid_request');
  const trail = (await sso.service.c.store.events('demo')).filter(e => e.type === 'auth.backchannel-logout');
  assert.equal(trail.length, 1);
  assert.equal(trail[0].actorId, 'idp:idp');
  assert.equal(trail[0].data.revoked, 1);
});

// @req FR-02 M3-3
test('a logout token with only sub ends every session of that person at this provider', async () => {
  const a = await signIn('emp-1', 'employee@corp.example', 'sid-4');
  const b = await signIn('emp-1', 'employee@corp.example');
  const other = await signIn('rev-1', 'reviewer@corp.example');
  const password = await sso.service.login('employee');
  assert.equal((await post(await sso.idp.logoutToken('/oidc', { sub: 'emp-1' }))).status, 200);
  assert.equal(await alive(a), false);
  assert.equal(await alive(b), false);
  assert.equal(await alive(other), true);
  // A local password session of the same person is not the IdP's to end.
  assert.equal(await alive(password), true);
});

// @req FR-02
test('invalid logout tokens are refused and end nothing', async () => {
  const session = await signIn('emp-1', 'employee@corp.example', 'sid-5');
  const { privateKey: foreign } = await generateKeyPair('RS256');
  const hourAgo = Math.floor(Date.now() / 1000) - 3600;
  const cases: [string, Promise<string> | string | undefined, string?][] = [
    ['missing token', undefined],
    ['not a JWT', 'not-a-jwt'],
    ['foreign signing key', sso.idp.logoutToken('/oidc', { sid: 'sid-5' }, { key: foreign })],
    ['wrong audience', sso.idp.logoutToken('/oidc', { sid: 'sid-5', aud: 'someone-else' })],
    ['wrong issuer', sso.idp.logoutToken('/other', { sid: 'sid-5' })],
    ['stale iat', sso.idp.logoutToken('/oidc', { sid: 'sid-5', iat: hourAgo })],
    ['no iat', sso.idp.logoutToken('/oidc', { sid: 'sid-5', iat: undefined })],
    ['no jti', sso.idp.logoutToken('/oidc', { sid: 'sid-5', jti: undefined })],
    ['no events claim', sso.idp.logoutToken('/oidc', { sid: 'sid-5' }, { omitEvents: true })],
    ['wrong event', sso.idp.logoutToken('/oidc', { sid: 'sid-5', events: { 'urn:other': {} } })],
    ['carries a nonce', sso.idp.logoutToken('/oidc', { sid: 'sid-5', nonce: 'n' })],
    ['neither sid nor sub', sso.idp.logoutToken('/oidc', {})],
    ['ID token type', sso.idp.logoutToken('/oidc', { sid: 'sid-5' }, { typ: 'at+jwt' })],
    [
      'unknown provider',
      sso.idp.logoutToken('/oidc', { sid: 'sid-5' }),
      '/api/v1/auth/oidc/backchannel-logout/demo/nope',
    ],
    ['unknown workspace', sso.idp.logoutToken('/oidc', { sid: 'sid-5' }), '/api/v1/auth/oidc/backchannel-logout/x/idp'],
  ];
  for (const [name, token, url] of cases) {
    const result = await post(await token, url);
    assert.equal(result.status, 400, `${name}: ${JSON.stringify(result.body)}`);
    assert.equal(result.body.error, 'invalid_request', name);
  }
  assert.equal(await alive(session), true);
});

// @req FR-02
test('the session records sid and issuer; sign-out offers the provider logout URL (RP-initiated)', async () => {
  const session = await signIn('emp-1', 'employee@corp.example', 'sid-6');
  const stored = (await sso.service.c.store.list('credential', demoScope)).find(c => c.sid === 'sid-6');
  assert.equal(stored?.issuer, sso.idp.origin + '/oidc');
  const out = await sso.service.request('POST', '/auth/logout', session);
  assert.equal(out.status, 200);
  const url = new URL(out.body.providerLogoutUrl);
  assert.equal(url.origin + url.pathname, sso.idp.origin + '/oidc/logout');
  assert.equal(url.searchParams.get('client_id'), 'pin-test-client');
  assert.equal(await alive(session), false);
  const password = await sso.service.login('employee');
  const local = await sso.service.request('POST', '/auth/logout', password);
  assert.equal(local.body.providerLogoutUrl, undefined);
});

// @req FR-03
test('a browser redeeming its sign-in code gets the session cookie, never the token', async () => {
  const persona = { sub: 'emp-1', email: 'employee@corp.example' };
  const landing = await sso.browse('/auth/oidc/start', persona, { provider: 'idp' });
  const response = await sso.service.app.inject({
    method: 'POST',
    url: '/api/v1/auth/oidc/redeem',
    headers: { 'x-pin-session': 'cookie', 'x-pin-csrf': '1', origin: 'http://localhost:80' },
    payload: { code: landing.params.get('code'), verifier: landing.verifier },
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().token, undefined);
  const cookie = String(response.headers['set-cookie']).split(';')[0];
  const me = await sso.service.app.inject({ method: 'GET', url: '/api/v1/me', headers: { cookie } });
  assert.equal(me.json().actor.sessionMethod, 'oidc');
});
