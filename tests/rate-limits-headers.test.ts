import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { TestService } from './harness.ts';
import { PgRateStore } from '../apps/server/src/rate-limits.ts';

let service: TestService;

before(async () => {
  process.env.PIN_RATE_AUTH_PER_MINUTE = '4';
  process.env.PIN_RATE_API_PER_MINUTE = '5';
  process.env.PIN_RATE_SCIM_PER_MINUTE = '2';
  service = await TestService.start();
});
after(async () => {
  await service.close();
});

const from = (
  remoteAddress: string,
  method: string,
  url: string,
  headers: Record<string, string> = {},
  payload?: any,
) => service.app.inject({ method: method as any, url, remoteAddress, headers, payload });

// @req FR-22
test('sign-in is limited per address with the standard error envelope and a request id', async () => {
  const login = () =>
    from('10.1.0.1', 'POST', '/api/v1/auth/login', {}, { username: 'admin', password: 'wrong-password' });
  for (let i = 0; i < 4; i++) assert.equal((await login()).statusCode, 401);
  const limited = await login();
  assert.equal(limited.statusCode, 429);
  const body = limited.json();
  assert.equal(body.code, 'PIN_429');
  assert.match(body.error, /Too many requests/);
  assert.match(body.requestId, /^[0-9a-f-]{36}$/);
  assert.ok(Number(limited.headers['retry-after']) > 0);
  // Another address is unaffected, and so is the rest of the API for the blocked one.
  const other = await from('10.1.0.2', 'POST', '/api/v1/auth/login', {}, { username: 'admin', password: 'x' });
  assert.equal(other.statusCode, 401);
  assert.equal((await from('10.1.0.1', 'GET', '/api/v1/auth/providers')).statusCode, 200);
});

// @req FR-22 INV-01
test('a percent-encoded path reaches the same route and the same sign-in limit', async () => {
  const login = (url: string) => from('10.1.0.9', 'POST', url, {}, { username: 'admin', password: 'wrong-password' });
  // The router decodes these before matching, so they are the login route; the limiter must see that too.
  const spellings = ['/%61pi/v1/auth/login', '/api/v1/auth/%6cogin', '/api/v1/%61uth/login', '/api/%761/auth/login'];
  for (const url of spellings) assert.equal((await login(url)).statusCode, 401);
  for (const url of spellings) assert.equal((await login(url)).statusCode, 429);
});

// @req FR-22
test('OIDC callback and step-up share the strict sign-in tier', async () => {
  for (let i = 0; i < 4; i++) await from('10.1.0.3', 'GET', '/api/v1/auth/oidc/callback?code=a&state=b');
  assert.equal((await from('10.1.0.3', 'GET', '/api/v1/auth/oidc/callback?code=a&state=b')).statusCode, 429);
  assert.equal((await from('10.1.0.3', 'POST', '/api/v1/auth/step-up/start', {}, {})).statusCode, 429);
});

// @req FR-22
test('ordinary routes are limited per credential, not per address', async () => {
  const token = await service.login('employee');
  const other = await service.login('reviewer');
  const me = (address: string, bearer: string) =>
    from(address, 'GET', '/api/v1/me', { authorization: `Bearer ${bearer}` });
  for (let i = 0; i < 5; i++) assert.equal((await me('10.1.1.1', token)).statusCode, 200);
  assert.equal((await me('10.1.1.1', token)).statusCode, 429);
  // Same address, different credential, still served.
  assert.equal((await me('10.1.1.1', other)).statusCode, 200);
  // Same credential from another address shares the credential's budget.
  assert.equal((await me('10.1.1.2', token)).statusCode, 429);
});

// @req FR-22
test('SCIM routes have their own, stricter tier', async () => {
  const hit = () => from('10.1.2.1', 'GET', '/scim/v2/Users', { authorization: 'Bearer scim-token-ZQX' });
  // An unknown SCIM token is refused (401), and the third request in the window hits the SCIM tier.
  assert.equal((await hit()).statusCode, 401);
  assert.equal((await hit()).statusCode, 401);
  assert.equal((await hit()).statusCode, 429);
});

// @req FR-22
test('rotating invalid tokens does not escape the per-address ceiling', async () => {
  service.c.config.rateLimits.ip = 3;
  try {
    const guess = (i: number) => from('10.1.3.1', 'GET', '/api/v1/me', { authorization: `Bearer guess-${i}` });
    for (let i = 0; i < 3; i++) assert.equal((await guess(i)).statusCode, 401);
    assert.equal((await guess(9)).statusCode, 429);
  } finally {
    service.c.config.rateLimits.ip = 100000;
  }
});

// @req FR-22
test('health is not rate limited', async () => {
  for (let i = 0; i < 8; i++) assert.equal((await from('10.1.4.1', 'GET', '/health')).statusCode, 200);
});

// @req FR-22
test('counters are shared through Postgres, so a second replica sees the first one hits', async () => {
  const replica = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  try {
    const first = new PgRateStore(service.c.store.pool);
    const second = new PgRateStore(replica);
    const key = 'ip:shared-test';
    assert.equal((await first.hit(key, 60000)).current, 1);
    assert.equal((await second.hit(key, 60000)).current, 2);
    assert.equal((await first.hit(key, 60000)).current, 3);
    // An expired window starts over.
    const short = 'ip:short-window';
    assert.equal((await first.hit(short, 5)).current, 1);
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal((await second.hit(short, 5)).current, 1);
  } finally {
    await replica.end();
  }
});

// @req FR-22 INV-10
test('security headers are present on API responses', async () => {
  const response = await from('10.1.5.1', 'GET', '/api/v1/auth/providers');
  const csp = String(response.headers['content-security-policy']);
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /object-src 'none'/);
  assert.ok(!/script-src[^;]*unsafe-inline/.test(csp));
  assert.equal(response.headers['x-content-type-options'], 'nosniff');
  assert.equal(response.headers['referrer-policy'], 'no-referrer');
  assert.equal(response.headers['x-frame-options'], 'DENY');
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(response.headers['strict-transport-security'], undefined);
});
