import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { TestService } from './harness.ts';
import { digest } from '../apps/server/src/store.ts';

let service: TestService;
let admin: string;
const origin = 'http://localhost:80';
const browser = { 'x-pin-csrf': '1', origin, 'x-pin-session': 'cookie' };

before(async () => {
  service = await TestService.start();
  admin = await service.login('admin');
});
after(() => service.close());

async function inject(method: string, path: string, headers: Record<string, string>, body?: unknown) {
  const response = await service.app.inject({
    method: method as any,
    url: '/api/v1' + path,
    headers,
    payload: body as any,
  });
  return { status: response.statusCode, body: response.body ? response.json() : undefined, headers: response.headers };
}
async function cookieLogin(username = 'employee') {
  const login = await inject('POST', '/auth/login', browser, { username, password: service.password });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  const set = String(login.headers['set-cookie']);
  return { login, set, cookie: set.split(';')[0] };
}
const credentialOf = (token: string) => service.c.store.locate('credential', digest(token));
const setCredential = (token: string, fields: Record<string, unknown>) =>
  service.c.store.pool.query(`UPDATE records SET data = data || $2::jsonb WHERE kind='credential' AND id=$1`, [
    digest(token),
    JSON.stringify(fields),
  ]);

// @req FR-03 INV-08
test('a browser sign-in sets an HttpOnly SameSite=Strict cookie on /api and never returns the token', async () => {
  const { login, set, cookie } = await cookieLogin();
  assert.match(set, /^pin_session=[A-Za-z0-9_-]{43};/);
  for (const part of ['HttpOnly', 'SameSite=Strict', 'Path=/api']) assert.ok(set.includes(part), part);
  assert.ok(!set.includes('Secure'), 'plain HTTP gets no Secure flag');
  assert.equal(login.body.token, undefined);
  assert.equal(login.body.session.transport, 'cookie');
  assert.equal(login.body.session.idleTimeoutMinutes, 15);
  // Reads need no CSRF header.
  const me = await inject('GET', '/me', { cookie });
  assert.equal(me.status, 200);
  assert.equal(me.body.actor.id, 'employee');
  assert.equal(me.body.session.transport, 'cookie');
});

// @req FR-03
test('the cookie is Secure when the service is reached over TLS', async () => {
  service.c.config.publicUrl = 'https://pin.example';
  try {
    const login = await inject(
      'POST',
      '/auth/login',
      { ...browser, origin: 'https://pin.example' },
      { username: 'employee', password: service.password },
    );
    assert.match(String(login.headers['set-cookie']), /; Secure/);
  } finally {
    service.c.config.publicUrl = undefined;
  }
});

// @req FR-03
test('cookie writes need the CSRF header and a same-site Origin; bearer requests do not', async () => {
  const { cookie } = await cookieLogin();
  const body = { name: 'Synthetic laptop' };
  const refused: Record<string, string>[] = [
    { cookie, origin },
    { cookie, 'x-pin-csrf': '1' },
    { cookie, 'x-pin-csrf': '1', origin: 'https://evil.example' },
    { cookie, 'x-pin-csrf': '0', origin },
  ];
  for (const headers of refused) {
    const result = await inject('POST', '/devices', headers, body);
    assert.equal(result.status, 403, JSON.stringify(headers));
    assert.equal(result.body.error, 'Cross-site request refused');
  }
  assert.equal((await inject('POST', '/devices', { cookie, 'x-pin-csrf': '1', origin }, body)).status, 200);
  // Sign-in asking for the cookie follows the same rule, so another site cannot sign a browser in.
  const forced = await inject(
    'POST',
    '/auth/login',
    { 'x-pin-session': 'cookie', origin: 'https://evil.example' },
    {
      username: 'employee',
      password: service.password,
    },
  );
  assert.equal(forced.status, 403);
  // SDK, desktop and tests keep using bearer tokens without any of this.
  const bearer = await service.login('employee');
  assert.equal((await service.request('POST', '/devices', bearer, body)).status, 200);
});

// @req FR-03 M3-3
test('sign-out revokes the cookie session and clears the cookie', async () => {
  const { cookie } = await cookieLogin();
  const out = await inject('POST', '/auth/logout', { cookie, 'x-pin-csrf': '1', origin });
  assert.equal(out.status, 200);
  assert.match(String(out.headers['set-cookie']), /^pin_session=; .*Max-Age=0/);
  assert.equal((await inject('GET', '/me', { cookie })).status, 401);
});

// @req FR-03
test('an idle human session locks: refused with sessionEnd idle, revoked, recorded once', async () => {
  const token = await service.login('employee');
  await setCredential(token, { lastActiveAt: Date.now() - 16 * 60_000 });
  const locked = await service.request('GET', '/me', token);
  assert.equal(locked.status, 401);
  assert.equal(locked.body.sessionEnd, 'idle');
  assert.equal((await credentialOf(token))?.data.revokedReason, 'idle');
  const again = await service.request('GET', '/me', token);
  assert.equal(again.status, 401);
  assert.equal(again.body.sessionEnd, undefined);
  const ended = (await service.c.store.events('demo')).filter(e => e.type === 'auth.session-ended');
  assert.equal(ended.length, 1);
  assert.equal(ended[0].actorId, 'employee');
});

// @req FR-03
test('activity is recorded at most once a minute, and background polling does not count as activity', async () => {
  const token = await service.login('employee');
  const twoMinutesAgo = Date.now() - 120_000;
  await setCredential(token, { lastActiveAt: twoMinutesAgo });
  await service.request('GET', '/me', token, undefined, { 'x-pin-background': '1' });
  assert.equal((await credentialOf(token))?.data.lastActiveAt, twoMinutesAgo);
  await service.request('GET', '/me', token);
  const touched = (await credentialOf(token))!.data.lastActiveAt;
  assert.ok(touched > twoMinutesAgo);
  await service.request('GET', '/me', token);
  assert.equal((await credentialOf(token))?.data.lastActiveAt, touched);
});

// @req FR-03
test('a session ends at the absolute lifetime, and shortening it applies to existing sessions', async () => {
  const old = await service.login('employee');
  await setCredential(old, { issuedAt: Date.now() - 13 * 3_600_000, lastActiveAt: Date.now() });
  const expired = await service.request('GET', '/me', old);
  assert.equal(expired.status, 401);
  assert.equal(expired.body.sessionEnd, 'expired');
  const recent = await service.login('employee');
  await setCredential(recent, { issuedAt: Date.now() - 2 * 3_600_000 });
  assert.equal((await service.request('GET', '/me', recent)).status, 200);
  const changed = await setLifetimes({ sessionAbsoluteHours: 1 });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.equal((await service.request('GET', '/me', recent)).body.sessionEnd, 'expired');
  await setLifetimes({ sessionAbsoluteHours: 12 });
});

// @req FR-03 M5-1
test('lifetimes are per workspace: admin only, bounded, with reason, fresh authentication and a Trail event', async () => {
  const employee = await service.login('employee');
  assert.equal((await setLifetimes({ sessionIdleMinutes: 30 }, employee)).status, 403);
  assert.equal((await setLifetimes({ sessionIdleMinutes: 30 }, admin, 'wrong')).status, 401);
  assert.equal((await setLifetimes({ sessionIdleMinutes: 2 })).status, 400);
  assert.equal((await setLifetimes({ sessionAbsoluteHours: 48 })).status, 400);
  assert.equal((await setLifetimes({ sessionIdleMinutes: 120, sessionAbsoluteHours: 1 })).status, 400);
  const saved = await setLifetimes({ sessionIdleMinutes: 30 });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.sessionIdleMinutes, 30);
  assert.equal(saved.body.sessionAbsoluteHours, 12);
  const me = await service.request('GET', '/me', await service.login('employee'));
  assert.equal(me.body.session.idleTimeoutMinutes, 30);
  const trail = (await service.c.store.events('demo')).filter(e => e.type === 'identity.settings-changed').at(-1)!;
  assert.equal(trail.data.settings.sessionIdleMinutes, 30);
  assert.equal(trail.data.reason, 'Synthetic session policy');
  // Fifteen idle minutes are no longer enough to lock.
  const token = await service.login('employee');
  await setCredential(token, { lastActiveAt: Date.now() - 16 * 60_000 });
  assert.equal((await service.request('GET', '/me', token)).status, 200);
  await setLifetimes({ sessionIdleMinutes: 15 });
});

// @req FR-03
test('API keys and paired devices keep their own lifetimes and never lock for inactivity', async () => {
  const key = await service.request('POST', '/api-keys', admin, {
    name: 'app',
    scopes: ['runs:read'],
    reason: 'Synthetic client',
    password: service.password,
  });
  await setCredential(key.body.token, { lastActiveAt: Date.now() - 86_400_000, issuedAt: Date.now() - 86_400_000 });
  assert.equal((await service.request('GET', '/me', key.body.token)).status, 200);
  const session = await service.login('employee');
  const device = await service.request('POST', '/devices', session, { name: 'Synthetic Mac' });
  await setCredential(device.body.token, { lastActiveAt: Date.now() - 3_600_000 });
  assert.equal((await service.request('GET', `/devices/${device.body.id}`, device.body.token)).status, 200);
  assert.equal((await credentialOf(device.body.token))?.data.revoked, undefined);
});

async function setLifetimes(fields: Record<string, number>, token = admin, password = service.password) {
  const current = (await service.request('GET', '/identity/settings', admin)).body;
  return service.request('PUT', '/identity/settings', token, {
    version: current.version,
    allowPassword: current.allowPassword,
    breakGlassAdminId: current.breakGlassAdminId,
    stepUpRequireMfa: current.stepUpRequireMfa,
    ...fields,
    reason: 'Synthetic session policy',
    password,
  });
}
