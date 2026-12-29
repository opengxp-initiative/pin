import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';

// FR-37 network rule in deploy/compose.yml, checked statically (deploy/egress-check.sh checks the running networks):
// the app is on internal, isolated networks only; only the gateway and the ingress forwarder have a network with a
// route out; only the gateway resolves the DGX relay. Plus the forwarder itself.

const compose = readFileSync('deploy/compose.yml', 'utf8');

/** One block of an indentation-structured YAML file (the repository has no YAML parser on purpose). */
function block(text: string, header: string, indent: number) {
  const lines = text.split('\n');
  const start = lines.findIndex(line => line === ' '.repeat(indent) + header);
  assert.ok(start >= 0, `${header} not found`);
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() && !line.trimStart().startsWith('#') && line.length - line.trimStart().length <= indent) break;
    body.push(line);
  }
  return body.join('\n');
}

const services = block(compose, 'services:', 0);
const networks = block(compose, 'networks:', 0);
const serviceNetworks = (name: string) => {
  const match = /\n {4}networks: \[([^\]]*)\]/.exec('\n' + block(services, `${name}:`, 2));
  assert.ok(match, `${name} lists its networks`);
  return match[1].split(',').map(n => n.trim());
};
const isolated = (name: string) => {
  const definition = block(networks, `${name}:`, 2);
  return /internal: true/.test(definition) && /gateway_mode_ipv4: isolated/.test(definition);
};

// @req FR-37 INV-12
test('compose: the app is on internal, isolated networks only, with no published port and no host entry', () => {
  const app = block(services, 'app:', 2);
  assert.deepEqual(serviceNetworks('app').sort(), ['browser', 'data', 'extract', 'models', 'witness']);
  for (const name of serviceNetworks('app')) assert.ok(isolated(name), `${name} is internal and isolated`);
  for (const key of ['ports:', 'extra_hosts:', 'network_mode:', '<<: [']) assert.ok(!app.includes(key), key);
  for (const name of ['db', 'migrate', 'demo', 'browser', 'extract', 'witness'])
    for (const network of serviceNetworks(name)) assert.ok(isolated(network), `${name} on ${network}`);
});

// @req FR-37 INV-12
test('compose: only the gateway and the forwarder leave the internal networks, and only the gateway reaches the relay', () => {
  const open = ['edge', 'egress'];
  for (const name of open) assert.ok(!/internal: true/.test(block(networks, `${name}:`, 2)), name);
  assert.match(block(networks, 'edge:', 2), /enable_ip_masquerade: 'false'/);
  assert.match(block(networks, 'egress:', 2), /gateway: \$\{PIN_RELAY_ADDRESS:-10\.213\.240\.1\}/);
  const members = ['app', 'db', 'migrate', 'demo', 'browser', 'extract', 'witness', 'gateway', 'ingress'].flatMap(s =>
    serviceNetworks(s)
      .filter(n => open.includes(n))
      .map(n => `${s}@${n}`),
  );
  assert.deepEqual(members.sort(), ['gateway@egress', 'ingress@edge']);
  assert.equal(compose.match(/host\.docker\.internal:\$\{PIN_RELAY_ADDRESS/g)?.length, 1);
  assert.match(block(services, 'gateway:', 2), /- 'host\.docker\.internal:\$\{PIN_RELAY_ADDRESS:-10\.213\.240\.1\}'/);
  assert.doesNotMatch(compose, /host-gateway/);
  const ingress = block(services, 'ingress:', 2);
  assert.doesNotMatch(ingress, /secrets:|volumes:|environment:/);
  assert.match(ingress, /'127\.0\.0\.1:3300:3300'/);
});

// @req FR-37
test('the ingress forwarder copies bytes both ways and refuses a malformed route', async () => {
  const echo = createServer(socket => socket.pipe(socket)).listen(0, '127.0.0.1');
  await once(echo, 'listening');
  const upstream = (echo.address() as AddressInfo).port;
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = (probe.address() as AddressInfo).port;
  probe.close();
  const child = spawn(process.execPath, ['deploy/ingress-forward.mjs', `${port}=127.0.0.1:${upstream}`]);
  try {
    await once(child.stdout, 'data');
    const socket = connect(port, '127.0.0.1');
    socket.end('X-Forwarded-For: 203.0.113.7\r\n');
    const chunks: Buffer[] = [];
    for await (const chunk of socket) chunks.push(chunk as Buffer);
    assert.equal(Buffer.concat(chunks).toString(), 'X-Forwarded-For: 203.0.113.7\r\n');
  } finally {
    child.kill();
    echo.close();
  }
  const bad = spawn(process.execPath, ['deploy/ingress-forward.mjs', '3300=app']);
  const [code] = await once(bad, 'exit');
  assert.equal(code, 1);
});
