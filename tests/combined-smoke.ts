// Run only with deploy/compose.smoke.sh. The helper creates the real Fastify server and a disposable database.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as pause } from 'node:timers/promises';
import { fixtureDocx } from '../apps/server/src/documents.ts';
import { readChain, type ChainLink } from '../apps/server/src/trail-chain.ts';
import { TestService } from './harness.ts';
import { untilTerminal } from './workspace-support.ts';
import { syntheticPdf } from './pdf-fixture.ts';

assert.equal(process.env.PIN_TEST_ROOT_DATABASE_URL?.split('@').at(-1), 'db:5432/pin');
const ipv4 = await readFile('/proc/net/route', 'utf8');
assert(!ipv4.split('\n').some(row => row.split(/\s+/)[1] === '00000000'), 'app has a default route');
const ipv6 = await readFile('/proc/net/ipv6_route', 'utf8').catch(() => '');
assert(!ipv6.split('\n').some(row => /^0{32} 00 /.test(row) && !row.endsWith('lo')), 'app has an IPv6 default route');
console.log('PASS app has no default route');
for (let n = 0; ; n++) {
  if (
    await fetch('http://gateway:8480/healthz', { signal: AbortSignal.timeout(2000) }).then(
      r => r.ok,
      () => false,
    )
  )
    break;
  if (n > 25) throw new Error('gateway failed to start');
  await pause(500);
}
for (const token of ['', 'invalid']) {
  const refused = await fetch('http://gateway:8480/127.0.0.1:8080/v1/chat/completions', {
    method: 'POST',
    headers: token ? { 'pin-admission-ticket': token } : {},
    body: '{}',
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(refused.status, 403);
}
console.log('PASS gateway refused missing and invalid admission tickets');
const service = await TestService.start();
try {
  const admin = await service.login('admin'),
    employee = await service.login('employee'),
    reviewer = await service.login('reviewer');
  await service.enableTestModel(admin);
  const ok = async (method: string, path: string, who: string, body?: unknown) => {
    const response = await service.request(method, path, who, body);
    assert.equal(response.status, 200, path + ': ' + String(response.body?.error ?? response.status));
    return response.body;
  };
  const run = await ok('POST', '/runs', employee, {
    mode: 'documents',
    model: 'test',
    preset: 'completeness',
    input: 'Synthetic uploads',
  });
  for (const [name, bytes] of [
    ['fixture.pdf', syntheticPdf()],
    ['fixture.docx', await fixtureDocx('Purpose: synthetic extraction')],
  ] as const) {
    const source = await ok('POST', '/runs/' + run.id + '/sources', employee, {
      name,
      rawBase64: bytes.toString('base64'),
    });
    assert.match(source.text, /Purpose/);
  }
  console.log('PASS extract parsed PDF and DOCX uploads');
  // The built-in test provider is in-process. Exercise gateway dispatch via a second, isolated synthetic fixture.
  const id = 'sha256:' + '1'.repeat(64);
  const reason = 'Synthetic smoke exercise',
    password = service.password;
  const proposed = await ok('POST', '/models', admin, {
    route: 'smoke',
    modelId: 'synthetic',
    endpoint: 'http://127.0.0.1:8080/v1',
    location: 'company-private',
    trust: 'operator-attested',
    provenanceKind: 'owned-artifact',
    provenance: 'Isolated fixture without weights',
    dataLocation: 'Local fixture',
    configuredItemId: id,
    reason,
    password,
  });
  await ok('POST', '/models/smoke/decision', reviewer, {
    decision: 'approve',
    expectedVersion: proposed.version,
    reason,
    password,
  });
  const policy = await ok('GET', '/policy', admin);
  await ok('PUT', '/policy', admin, {
    ...policy,
    models: ['test', 'smoke'],
    defaultModels: undefined,
    reason,
    password,
  });
  const call = await ok('POST', '/runs', employee, {
    mode: 'chat',
    model: 'smoke',
    preset: 'general',
    input: 'Synthetic model exercise',
  });
  const done = await untilTerminal(service, employee, call.id);
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  assert.equal(done.output, 'Synthetic gateway response.');
  const evidence = await ok('GET', '/runs/' + call.id + '/evidence', employee);
  const settled = evidence.manifest.events.find((e: { type: string }) => e.type === 'model.settled');
  assert.equal(settled?.data.configuredItemId, id);
  assert.equal(evidence.manifest.reservations.length, 0);
  console.log('PASS gateway admitted the signed request and preserved fixture identity');
  const anchor = await ok('POST', '/admin/trail/anchors', admin, { reason, password });
  assert.equal(anchor.trigger, 'on-demand');
  const links: ChainLink[] = [];
  await readChain(service.c.store.pool, 'demo', link => links.push(link));
  assert.ok(links.length);
  assert.equal(links.at(-1)?.hash, anchor.hash);
  await writeFile('/export/links.json', JSON.stringify(links));
  links[0].payload += ' ';
  await writeFile('/export/altered.json', JSON.stringify(links));
} finally {
  await service.close();
}
