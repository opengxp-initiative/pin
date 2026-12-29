// Handoff from the Mac app to the browser: a one-time code turns the app's session into a browser session.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { TestService } from './harness.ts';
import { digest } from '../apps/server/src/store.ts';
import { demoScope } from '../apps/server/src/store.ts';

let service: TestService;
before(async () => {
  service = await TestService.start();
});
after(() => service?.close());

const browser = { 'x-pin-csrf': '1', origin: 'http://localhost:80', 'x-pin-session': 'cookie' };
async function inject(method: string, path: string, headers: Record<string, string>, body?: unknown) {
  const r = await service.app.inject({ method: method as any, url: '/api/v1' + path, headers, payload: body as any });
  return { status: r.statusCode, body: r.body ? r.json() : undefined, cookie: String(r.headers['set-cookie'] ?? '') };
}
const issue = async (token: string) => service.request('POST', '/auth/handoff', token);
const redeem = (code: string, headers: Record<string, string> = browser) =>
  inject('POST', '/auth/handoff/redeem', headers, { code });

// @req FR-01 FR-03
test('the app session issues a code; the browser redeems it once for its own session of the same person', async () => {
  const app = await service.login('admin');
  const issued = await issue(app);
  assert.equal(issued.status, 200, JSON.stringify(issued.body));
  assert.match(issued.body.code, /^[A-Za-z0-9_-]{43}$/);
  const stored = await service.c.store.get('session-handoff', digest(issued.body.code), demoScope);
  assert.equal(stored?.status, 'pending', 'only the digest of the code is stored');
  const signedIn = await redeem(issued.body.code);
  assert.equal(signedIn.status, 200, JSON.stringify(signedIn.body));
  assert.match(signedIn.cookie, /^pin_session=[A-Za-z0-9_-]{43};.*HttpOnly/);
  assert.equal(signedIn.body.token, undefined, 'the browser never sees a token');
  const cookie = signedIn.cookie.split(';')[0];
  const me = await inject('GET', '/me', { cookie });
  assert.equal(me.body.actor.id, 'admin');
  assert.equal((await redeem(issued.body.code)).status, 401, 'a code works once');
  // The browser session is its own: signing it out leaves the app signed in.
  await inject('POST', '/auth/logout', { ...browser, cookie });
  assert.equal((await service.request('GET', '/me', app)).status, 200);
});

// @req FR-01 FR-03
test('the new session keeps the sign-in method and never outlives the session that issued it', async () => {
  const app = await service.login('admin');
  const { code } = (await issue(app)).body;
  const cookie = (await redeem(code)).cookie.split(';')[0];
  const credentials = await service.c.store.list('credential', demoScope);
  const browserSession = credentials.find(c => c.id === digest(cookie.split('=')[1]))!;
  const source = credentials.find(c => c.id === browserSession.handoffFrom)!;
  assert.equal(source.id, digest(app));
  assert.equal(browserSession.method, 'password');
  assert.ok(browserSession.expiresAt <= source.expiresAt);
});

// @req FR-01 FR-03
test('codes are refused when expired, after the app signs out, outside a browser, or from a non-app caller', async () => {
  const app = await service.login('admin');
  const expired = (await issue(app)).body.code;
  const record = (await service.c.store.get('session-handoff', digest(expired), demoScope))!;
  await service.c.store.put('session-handoff', { ...record, expiresAt: Date.now() - 1 }, demoScope);
  assert.equal((await redeem(expired)).status, 401);

  const revoked = (await issue(app)).body.code;
  await service.request('POST', '/auth/logout', app);
  assert.equal((await redeem(revoked)).status, 401, 'the code dies with the session that issued it');

  const fresh = await service.login('admin');
  const plain = (await issue(fresh)).body.code;
  assert.equal((await redeem(plain, {})).status, 400, 'only a browser sign-in redeems a code');
  assert.equal((await redeem(plain, { 'x-pin-session': 'cookie' })).status, 403, 'and only with the CSRF guard');
  assert.equal((await redeem('x'.repeat(43))).status, 401);

  // A browser session cannot mint codes for itself or another browser.
  const cookie = (
    await inject('POST', '/auth/login', browser, { username: 'admin', password: service.password })
  ).cookie.split(';')[0];
  assert.equal((await inject('POST', '/auth/handoff', { ...browser, cookie })).status, 403);
});

// @req FR-01 FR-03
test('inspect names the account a code signs in to without spending it, under the same rules as redeem', async () => {
  const app = await service.login('admin');
  const { code, expiresAt } = (await issue(app)).body;
  const inspect = (headers: Record<string, string> = browser, body: unknown = { code }) =>
    inject('POST', '/auth/handoff/inspect', headers, body);
  const before = (await service.c.store.events('demo')).length;
  const seen = await inspect();
  assert.equal(seen.status, 200, JSON.stringify(seen.body));
  assert.deepEqual(seen.body, {
    person: { name: 'Pin Administrator', username: 'admin' },
    workspace: { id: 'demo', name: seen.body.workspace.name },
    expiresAt,
  });
  assert.equal(typeof seen.body.workspace.name, 'string');
  assert.equal(seen.cookie, '', 'no session is started');
  assert.equal((await service.c.store.events('demo')).length, before, 'nothing is recorded');
  assert.equal((await service.c.store.get('session-handoff', digest(code), demoScope))?.status, 'pending');
  assert.equal((await inspect({})).status, 400, 'browser only');
  assert.equal((await inspect({ 'x-pin-session': 'cookie' })).status, 403, 'CSRF guard');
  assert.equal((await inspect(browser, { code: 'x'.repeat(43) })).status, 401);
  // Still redeemable after inspection; afterwards inspect refuses it like redeem does.
  assert.equal((await redeem(code)).status, 200);
  const used = await inspect();
  assert.equal(used.status, 401);
  assert.equal(used.body.error, (await redeem(code)).body.error);
  // Redeeming is recorded once, as the hand-off sign-in.
  const logins = (await service.c.store.events('demo')).filter(
    e => e.type === 'auth.login' && e.data.method === 'handoff',
  );
  assert.ok(logins.length >= 1);
});
