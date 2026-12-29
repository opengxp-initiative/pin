// Egress gateway mode (FR-37): the server reads no provider key and sends model requests only to the gateway, as
// `<gateway>/<host><path>` with an admission ticket. A loopback stand-in plays the gateway and verifies each ticket.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NonceCache, TicketError, checkTicketRequest, ticketKeyId, verifyTicket } from '@pin/runtime-pi/testing';
import { TestService } from './harness.ts';
import { untilTerminal } from './workspace-support.ts';
import { EgressGateway } from '../apps/server/src/egress-gateway.ts';
import { ephemeralAdmissionTickets } from '../apps/server/src/admission-tickets.ts';
import { Checks } from '../scripts/iq-oq/checks.ts';
import { gatewayCheck } from '../scripts/iq-oq/iq.ts';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const keys = new Map([[ticketKeyId(publicKey), createPublicKey(privateKey)]]);
const seen: Array<{ path: string; authorization?: string; verdict: string; host?: string; reservation?: unknown }> = [];
let service: TestService;
let tokens: Record<string, string>;
let gateway: Server;
let dir: string;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pin-egress-'));
  await writeFile(join(dir, 'admission.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  gateway = await startGateway();
  delete process.env.PIN_DEEPSEEK_KEY_FILE;
  Object.assign(process.env, {
    PIN_ADMISSION_KEY_FILE: join(dir, 'admission.pem'),
    PIN_EGRESS_GATEWAY_URL: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`,
  });
  service = await TestService.start();
  tokens = {
    admin: await service.login('admin'),
    employee: await service.login('employee'),
    reviewer: await service.login('reviewer'),
  };
  await service.enableTestModel(tokens.admin);
});

after(async () => {
  await service?.close();
  gateway?.close();
  delete process.env.PIN_ADMISSION_KEY_FILE;
  delete process.env.PIN_EGRESS_GATEWAY_URL;
  await rm(dir, { recursive: true, force: true });
});

const call = (method: string, path: string, who: string, body?: unknown) =>
  service.request(method, path, tokens[who], body);

// @req FR-37 INV-08 INV-11 INV-12
test('a hosted run goes only to the gateway, with a valid ticket for the provider host and no provider key', async () => {
  const policy = (await call('GET', '/policy', 'admin')).body;
  if (!policy.models.includes('deepseek')) policy.models.push('deepseek');
  const put = await call('PUT', '/policy', 'admin', { ...policy, reason: 'Gateway test', password: service.password });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  const created = await call('POST', '/runs', 'employee', {
    mode: 'chat',
    preset: 'general',
    model: 'deepseek',
    input: 'Synthetic gateway question',
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const done = await untilTerminal(service, tokens.employee, created.body.id);
  assert.equal(done.status, 'completed', done.error);
  assert.equal(done.output, 'Synthetic gateway answer.');
  assert.equal(seen.length, 1);
  const [request] = seen;
  assert.equal(request.verdict, 'ok');
  assert.equal(request.path, '/api.deepseek.com/chat/completions');
  assert.equal(request.host, 'api.deepseek.com');
  assert.equal(typeof request.reservation, 'string');
  // The app had no key to send: whatever it puts in authorization is a placeholder the gateway drops.
  assert.doesNotMatch(request.authorization ?? '', /sk-/);
});

// @req FR-37 INV-08 INV-12
test('IQ-GATEWAY passes only when the gateway trusts the key, the app holds no key and no model host is reachable', async () => {
  // Only loopback routes stay approved, so the reach probe never leaves this machine.
  const revoked = await call('POST', '/models/deepseek/decision', 'reviewer', {
    decision: 'revoke',
    expectedVersion: 1,
    reason: 'Keep the probe on loopback',
    password: service.password,
  });
  assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
  await registerClosed();
  const facts = (await call('GET', '/admin/iq-oq/installation', 'admin')).body;
  const g = facts.gateway;
  assert.equal(g.configured, true);
  assert.equal(g.ticketKeySource, 'file');
  assert.deepEqual(g.gatewayTrusts, [g.ticketKeyId]);
  assert.deepEqual(g.appCredentials, []);
  assert.deepEqual(g.directReach, [{ route: 'closed', host: '127.0.0.1:9', reachable: false }]);
  const secret = facts.secrets.find((s: any) => s.name === 'model credential "closedkey"');
  assert.deepEqual([secret.present, secret.heldBy], [false, 'egress gateway']);
  const real = new Checks();
  await gatewayCheck(real, facts);
  assert.equal(real.list[0].status, 'pass', real.list[0].detail);
  // Decided on synthetic reach facts, so the result does not depend on this machine's internet access.
  const verdict = async (directReach: unknown[], extra: Record<string, unknown> = {}) => {
    const checks = new Checks();
    await gatewayCheck(checks, { gateway: { ...g, directReach, ...extra } });
    return checks.list[0];
  };
  const unreachable = [{ route: 'deepseek', host: 'api.deepseek.com', reachable: false }];
  assert.equal((await verdict(unreachable)).status, 'pass');
  const leak = await verdict([{ route: 'deepseek', host: 'api.deepseek.com', reachable: true }]);
  assert.equal(leak.status, 'fail');
  assert.match(leak.detail, /can reach model hosts directly: deepseek/);
  assert.match((await verdict(unreachable, { appCredentials: ['deepseek'] })).detail, /holds provider credentials/);
  assert.match((await verdict(unreachable, { gatewayTrusts: ['0000000000000000'] })).detail, /does not trust/);
  const off = new Checks();
  await gatewayCheck(off, { gateway: { configured: false, ticketKeyId: 'x', ticketKeySource: 'ephemeral' } });
  assert.equal(off.list[0].status, 'info');
});

// @req FR-37 INV-12
test('gateway mode refuses a per-process ticket key and a gateway URL with a path or credentials', () => {
  const file = { source: 'file' } as never;
  assert.throws(
    () => EgressGateway.fromEnv({ PIN_EGRESS_GATEWAY_URL: 'http://gateway:8480' }, ephemeralAdmissionTickets()),
    /needs PIN_ADMISSION_KEY_FILE/,
  );
  for (const url of ['http://gateway:8480/v1', 'http://u:p@gateway', 'ftp://gateway', 'http://gateway/?x=1'])
    assert.throws(() => EgressGateway.fromEnv({ PIN_EGRESS_GATEWAY_URL: url }, file), /must be http/);
  assert.equal(EgressGateway.fromEnv({}, file), undefined);
  const base = EgressGateway.fromEnv({ PIN_EGRESS_GATEWAY_URL: 'http://gateway:8480' }, file)!;
  const route = (endpoint: string) => ({ endpoint }) as never;
  assert.equal(base.dispatchBase(route('https://api.deepseek.com')), 'http://gateway:8480/api.deepseek.com');
  assert.equal(
    base.dispatchBase(route('http://host.docker.internal:14000/v1')),
    'http://gateway:8480/host.docker.internal:14000/v1',
  );
});

/** A company-private route on a closed loopback port, with a named credential the app does not hold. */
async function registerClosed() {
  const proposed = await call('POST', '/models', 'admin', {
    route: 'closed',
    label: 'Closed loopback',
    modelId: 'synthetic-closed',
    endpoint: 'http://127.0.0.1:9/v1',
    location: 'company-private',
    trust: 'operator-attested',
    provenanceKind: 'mutable-alias',
    provenance: 'Synthetic endpoint nobody listens on',
    dataLocation: 'Test host loopback',
    credentialRef: 'closedkey',
    reason: 'Gateway IQ test route',
    password: service.password,
  });
  assert.equal(proposed.status, 200, JSON.stringify(proposed.body));
  const approved = await call('POST', '/models/closed/decision', 'reviewer', {
    decision: 'approve',
    expectedVersion: 1,
    reason: 'Checked synthetic route',
    password: service.password,
  });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
}

/** Verifies the ticket against the request the way the Rust gateway does, then streams a synthetic answer. */
async function startGateway() {
  const nonces = new NonceCache();
  const server = createServer(async (req: IncomingMessage, res) => {
    if (req.method === 'GET' && req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', ticketKeys: [...keys.keys()] }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const [, host, ...rest] = (req.url ?? '').split('/');
    const entry = { path: req.url ?? '', authorization: req.headers.authorization, verdict: 'ok' } as (typeof seen)[0];
    try {
      const header = req.headers['pin-admission-ticket'];
      const fields = verifyTicket(typeof header === 'string' ? header : undefined, { keys, nonces });
      checkTicketRequest(fields, {
        host,
        method: req.method ?? '',
        path: `/${rest.join('/')}`,
        body: Buffer.concat(chunks),
      });
      Object.assign(entry, { host: fields.host, reservation: fields.reservation });
    } catch (error) {
      entry.verdict = error instanceof TicketError ? error.reason : 'error';
    }
    seen.push(entry);
    if (entry.verdict !== 'ok') {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `Admission ticket refused: ${entry.verdict}` } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = (body: object) =>
      `data: ${JSON.stringify({ id: 'g', object: 'chat.completion.chunk', created: 0, model: 'deepseek-chat', ...body })}\n\n`;
    res.write(
      chunk({
        choices: [
          { index: 0, delta: { role: 'assistant', content: 'Synthetic gateway answer.' }, finish_reason: null },
        ],
      }),
    );
    res.write(chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }));
    res.write(chunk({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 } }));
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return server;
}
