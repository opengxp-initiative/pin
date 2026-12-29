import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { TestService } from './harness.ts';
import { untilTerminal } from './workspace-support.ts';

const secrets = {
  password: 'Pw-ZQX-never-in-logs-1',
  cookie: 'session=ZQX-cookie-secret',
  oidcCode: 'ZQX-oidc-code-value',
  oidcState: 'ZQX-oidc-state-value',
  prompt: 'ZQX confidential prompt about patient 4711',
  apiKey: 'ZQX-api-key-secret',
};
const lines: string[] = [];
const sink = new Writable({
  write(chunk, _encoding, done) {
    lines.push(...chunk.toString().split('\n').filter(Boolean));
    done();
  },
});
let service: TestService;

before(async () => {
  process.env.PIN_LOG_LEVEL = 'info';
  service = await TestService.start({ logStream: sink });
});
after(async () => {
  await service.close();
});

const logged = () => lines.map(line => JSON.parse(line));
const accessLines = () => logged().filter(entry => entry.msg === 'request completed');

// @req FR-22 INV-08
test('requests carrying secrets and prompt text leave none of them in the log output', async () => {
  const wrong = await service.app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    headers: { cookie: secrets.cookie },
    payload: { username: 'admin', password: secrets.password },
  });
  assert.equal(wrong.statusCode, 401);
  await service.app.inject({
    method: 'GET',
    url: `/api/v1/auth/oidc/callback?code=${secrets.oidcCode}&state=${secrets.oidcState}`,
  });
  await service.app.inject({
    method: 'GET',
    url: '/api/v1/me',
    headers: { authorization: `Bearer ${secrets.apiKey}`, cookie: secrets.cookie },
  });
  await service.enableTestModel(await service.login('admin'));
  const token = await service.login('employee');
  const run = (
    await service.request('POST', '/runs', token, {
      mode: 'chat',
      model: 'test',
      preset: 'general',
      input: secrets.prompt,
    })
  ).body;
  await untilTerminal(service, token, run.id);
  await service.request('GET', '/me', token, undefined, { cookie: secrets.cookie });

  const output = lines.join('\n');
  assert.ok(lines.length > 0, 'logging must be on for this test to mean anything');
  for (const [name, value] of Object.entries(secrets)) assert.ok(!output.includes(value), `${name} leaked into logs`);
  assert.ok(!output.includes('patient 4711'));
  assert.ok(!output.includes(token), 'bearer token leaked into logs');
  assert.ok(!output.includes('/auth/oidc/callback?'), 'query string leaked into logs');
});

// @req FR-22
test('each request logs one line with route pattern, status, duration, request id and pseudonymous actor', async () => {
  const token = await service.login('employee');
  const before = accessLines().length;
  await service.request('GET', '/me', token);
  const entry = accessLines()[before];
  assert.equal(entry.method, 'GET');
  assert.equal(entry.route, '/api/v1/me');
  assert.equal(entry.status, 200);
  assert.equal(typeof entry.durationMs, 'number');
  assert.match(entry.reqId, /^[0-9a-f-]{36}$/);
  assert.equal(entry.workspace, 'demo');
  assert.equal(entry.actor, 'employee');
  assert.equal(entry.level, 'info');
  assert.equal(entry.service, 'pin');
  assert.equal(entry.req, undefined);
});

// @req FR-22
test('unmatched URLs log a fixed route label, not the raw path', async () => {
  await service.app.inject({ method: 'GET', url: '/api/v1/documents/ZQX-private-id-123/missing' });
  const entry = accessLines().at(-1);
  assert.equal(entry.status, 404);
  assert.equal(entry.route, 'unmatched');
  assert.ok(!lines.join('\n').includes('ZQX-private-id-123'));
});

// @req FR-22 INV-08
test('background failures log a stack and the worker name; secret-named fields are censored', async () => {
  service.app.log.error(
    {
      worker: 'notifier',
      err: Object.assign(new Error('delivery failed'), { code: 'X1' }),
      password: secrets.password,
    },
    'background task failed',
  );
  const entry = logged().at(-1);
  assert.equal(entry.worker, 'notifier');
  assert.match(entry.err.stack, /delivery failed/);
  assert.equal(entry.err.code, 'X1');
  assert.equal(entry.password, '[redacted]');
});
