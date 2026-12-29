import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { baseRoute, engine, fakeCompletions, recorder } from '@pin/runtime-pi/testing';
import { EndpointNetwork, reachOf } from '../apps/server/src/endpoint-network.ts';
import { validateEndpoint } from '../apps/server/src/registry-model.ts';

// Model endpoints are judged by the addresses they resolve to, not by how the host is written.

// @req INV-12 FR-17
test('addresses are classified by CIDR for IPv4, IPv6 and IPv4-mapped forms', () => {
  for (const address of ['127.0.0.1', '127.8.9.10', '::1', '::ffff:127.0.0.1'])
    assert.equal(reachOf(address), 'loopback');
  for (const address of [
    '10.1.2.3',
    '172.31.255.255',
    '192.168.0.1',
    '169.254.169.254',
    '100.64.0.1',
    '100.127.255.254',
    '0.0.0.0',
    'fd12:3456::1',
    'fe80::1',
    '::',
    '::ffff:10.0.0.1',
    '::ffff:a9fe:a9fe',
    '64:ff9b::a00:1',
  ])
    assert.equal(reachOf(address), 'non-public', address);
  for (const address of ['8.8.8.8', '172.32.0.1', '100.128.0.1', '2606:4700::1111', '::ffff:8.8.8.8'])
    assert.equal(reachOf(address), 'public', address);
});

// @req INV-12 FR-17 FR-37
test('addresses are classified like the egress gateway on the shared vector', () => {
  const vector = JSON.parse(
    readFileSync(new URL('../docs/architecture/network-classes-vector.json', import.meta.url), 'utf8'),
  );
  const cases = Object.entries(vector.reach as Record<string, string[]>);
  assert.deepEqual(cases.map(([reach]) => reach).sort(), ['loopback', 'non-public', 'public']);
  for (const [reach, addresses] of cases)
    for (const address of addresses) assert.equal(reachOf(address), reach, address);
});

// @req INV-12 FR-17
test('hosted endpoints written as private literals in any spelling are refused at registration', () => {
  for (const endpoint of [
    'https://2130706433/v1', // decimal 127.0.0.1
    'https://0x7f.1/v1', // hex and short form
    'https://0177.0.0.1/v1', // octal
    'https://127.0.0.2/v1',
    'https://[::1]/v1',
    'https://[::ffff:10.0.0.1]/v1',
    'https://[fd00::1]/v1',
    'https://[fe80::1]/v1',
    'https://100.64.1.1/v1',
    'https://0.0.0.0/v1',
    'https://localhost/v1',
  ])
    assert.throws(() => validateEndpoint(endpoint, 'hosted'), /loopback or private-network/, endpoint);
  assert.equal(validateEndpoint('https://8.8.8.8/v1/', 'hosted'), 'https://8.8.8.8/v1');
  assert.equal(validateEndpoint('http://[::1]:9/v1', 'test'), 'http://[::1]:9/v1');
  assert.throws(() => validateEndpoint('http://10.0.0.1/v1', 'test'), /must be loopback/);
});

// @req INV-12 FR-17
test('a host name is decided on every address it resolves to', async () => {
  const answers: Record<string, string[]> = {
    'internal.example': ['10.0.0.5'],
    'split.example': ['93.184.216.34', 'fd00::5'],
    'public.example': ['93.184.216.34', '2606:2800:220:1::'],
  };
  const network = new EndpointNetwork(async host => answers[host] ?? []);
  await assert.rejects(network.check('https://internal.example/v1', 'hosted'), /private-network/);
  await assert.rejects(network.check('https://split.example/v1', 'hosted'), /fd00::5/);
  await assert.rejects(network.check('https://nowhere.example/v1', 'hosted'), /does not resolve/);
  await network.check('https://public.example/v1', 'hosted');
  await assert.rejects(network.check('http://public.example/v1', 'test'), /loopback/);
  await network.check('https://internal.example/v1', 'company-private');
  // Only hosted endpoints are checked again and called through the checked client when dispatched directly.
  assert.equal(await network.direct('https://internal.example/v1', 'company-private'), undefined);
  assert.equal(await network.direct('https://public.example/v1', 'hosted'), network.client('hosted'));
  await assert.rejects(network.direct('https://internal.example/v1', 'hosted'), /private-network/);
});

// @req INV-12 FR-17
test('dispatch connects only to the address it checked, so a rebound name is refused at connect time', async () => {
  const server = createServer((_req, res) => res.end('reached')).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const port = (server.address() as AddressInfo).port;
  // The name now resolves to loopback (as after DNS rebinding); registration had seen a public address.
  const network = new EndpointNetwork(async () => ['127.0.0.1']);
  try {
    const url = `http://rebound.example:${port}/`;
    await assert.rejects(network.client('hosted')(url), (error: any) => {
      assert.equal(error.cause?.code, 'EPINEGRESS');
      return true;
    });
    // The same lookup hands the socket the checked address: the company-private client reaches the server.
    assert.equal(await (await network.client('company-private')(url)).text(), 'reached');
  } finally {
    server.close();
  }
});

// The client is handed to the engine, which must send through it: Node's built-in fetch bundles another undici and
// refuses a pool built for this one, so this runs the in-house loop over HTTP with nothing but the client's lookup.
// @req INV-12 FR-17
test('the loop engine sends a direct call through the checked client, reaching a name only its lookup knows', async () => {
  const fake = await fakeCompletions([{ text: 'Synthetic answer.' }]);
  // models.example.test never reaches DNS: only the network's resolver turns it into the fake's address.
  const network = new EndpointNetwork(async host => (host === 'models.example.test' ? ['127.0.0.1'] : []));
  try {
    const endpoint = fake.endpoint.replace('127.0.0.1', 'models.example.test');
    const route = { ...baseRoute, route: 'private', location: 'company-private' as const, endpoint };
    const hooks = recorder(1024, route);
    const result = await engine('pin').run(
      {
        runId: 'checked-client',
        input: 'Synthetic',
        model: 'private',
        route,
        preset: 'general',
        fetch: network.client('company-private'),
      },
      hooks.callbacks,
    );
    assert.equal(result.output, 'Synthetic answer.');
    assert.deepEqual(fake.ticketVerdicts, ['ok']);
  } finally {
    await fake.close();
  }
});
