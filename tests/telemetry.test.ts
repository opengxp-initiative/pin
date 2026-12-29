import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-node';
import { resolveEndpoint, Telemetry } from '../apps/server/src/telemetry.ts';
import { TestService } from './harness.ts';
import { untilTerminal } from './workspace-support.ts';

const secrets = {
  prompt: 'ZQX confidential prompt about patient 4711',
  bearer: 'ZQX-bearer-secret',
  cookie: 'session=ZQX-cookie-secret',
  query: 'ZQX-query-secret',
};
const exporter = new InMemorySpanExporter();
let service: TestService;

before(async () => {
  service = await TestService.start({ telemetryExporter: exporter });
});
after(async () => {
  await service.close();
});

const spans = async () => {
  await service.c.telemetry!.flush();
  return exporter.getFinishedSpans();
};

// @req FR-22 INV-08 INV-12
test('spans cover requests, database timing, worker ticks and model attempts, and carry no content', async () => {
  await service.app.inject({
    method: 'GET',
    url: `/api/v1/me?q=${secrets.query}`,
    headers: { authorization: `Bearer ${secrets.bearer}`, cookie: secrets.cookie },
  });
  await service.enableTestModel(await service.login('admin'));
  const token = await service.login('employee');
  const body = { mode: 'chat', model: 'test', preset: 'general', input: secrets.prompt };
  const run = (await service.request('POST', '/runs', token, body)).body;
  await untilTerminal(service, token, run.id);
  // Ticks are traced by the worker runner that drives them in production.
  await service.c.workers.stop('notifier');
  service.c.workers.every('notifier', 60_000, () => service.notifier.tick(), { now: true });
  await service.c.workers.stop('notifier');
  const all = await spans();

  const http = all.find(s => s.name === 'GET /api/v1/me');
  assert.ok(http, 'request span named by method and route pattern');
  assert.equal(http.attributes['http.route'], '/api/v1/me');
  assert.equal(http.attributes['http.response.status_code'], 401);
  assert.ok(all.some(s => s.attributes['db.system.name'] === 'postgresql' && /^(SELECT|INSERT|UPDATE)/.test(s.name)));
  assert.ok(all.some(s => s.name === 'worker.tick notifier'));
  const attempt = all.find(s => s.name === 'model.attempt');
  assert.ok(attempt, 'model attempt span');
  assert.equal(typeof attempt.attributes['pin.model.output_tokens'], 'number');

  const dump = JSON.stringify(
    all.map(s => ({ name: s.name, attributes: s.attributes, events: s.events, resource: s.resource.attributes })),
  );
  for (const [name, value] of Object.entries(secrets)) assert.ok(!dump.includes(value), `${name} leaked into spans`);
  assert.ok(!dump.includes(token), 'token leaked into spans');
  assert.ok(!/gen_ai/.test(dump), 'no gen_ai attributes');
  assert.ok(!/"employee"|"admin"|@\w+\./.test(dump), 'no user names or emails');
  const allowed =
    /^(http\.(request\.method|route|response\.status_code)|db\.system\.name|pin\.(worker|model\.(route|outcome|input_tokens|output_tokens)))$/;
  for (const key of new Set(all.flatMap(s => Object.keys(s.attributes))))
    assert.match(key, allowed, `attribute ${key}`);
});

// @req FR-22 INV-08 INV-12
test('the OTLP endpoint must be enabled, configured and on the allowlist', () => {
  assert.equal(resolveEndpoint({}), undefined, 'off by default');
  assert.equal(resolveEndpoint({ OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.example.com' }), undefined);
  assert.throws(() => resolveEndpoint({ PIN_OTEL_ENABLED: '1' }), /requires OTEL_EXPORTER_OTLP_ENDPOINT/);
  const base = { PIN_OTEL_ENABLED: '1', OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.example.com:4318' };
  assert.throws(() => resolveEndpoint(base), /not in PIN_OTEL_ALLOWED_HOSTS/);
  assert.throws(() => resolveEndpoint({ ...base, PIN_OTEL_ALLOWED_HOSTS: 'evil.example.com' }), /not in/);
  assert.equal(
    resolveEndpoint({ ...base, PIN_OTEL_ALLOWED_HOSTS: 'otel.example.com:4318' })?.hostname,
    'otel.example.com',
  );
  const withCredentials = { ...base, OTEL_EXPORTER_OTLP_ENDPOINT: 'https://u:p@otel.example.com' };
  assert.throws(
    () => resolveEndpoint({ ...withCredentials, PIN_OTEL_ALLOWED_HOSTS: 'otel.example.com' }),
    /credentials/,
  );
  assert.equal(Telemetry.create({}), undefined);
});
