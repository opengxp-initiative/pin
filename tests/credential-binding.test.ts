import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../apps/server/src/config.ts';
import { boundHosts, permittedHost, readCredential } from '../apps/server/src/credentials.ts';

// A valid secret file for the name `relay-key`, so only the host binding decides whether it is read.
let dir: string;
let file: string;

/** The credential settings a server started with these variables (plus the relay-key file) would have. */
const credentials = (env: Record<string, string> = {}) =>
  loadConfig({ PIN_CREDENTIAL_FILE_RELAY_KEY: file, ...env }).credentials;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pin-credential-'));
  file = join(dir, 'relay-key');
  await writeFile(file, 'synthetic-secret-value-0123456789\n');
});

after(() => rm(dir, { recursive: true, force: true }));

// @req INV-08 INV-12 M4-6
test('a credential without a host binding is sent nowhere, even when its secret file is configured and valid', async () => {
  const unbound = credentials();
  assert.equal(boundHosts(unbound, 'relay-key'), undefined);
  for (const destination of ['https://relay.example/v1', 'http://127.0.0.1:4000/v1', 'smtp://mail.example', 'nonsense'])
    assert.equal(permittedHost(unbound, 'relay-key', destination), false, destination);
  await assert.rejects(readCredential(unbound, 'relay-key', 'https://relay.example/v1'), {
    statusCode: 503,
    message: 'Credential "relay-key" has no host binding; set PIN_CREDENTIAL_HOSTS_RELAY_KEY',
  });
  // An empty or blank binding is no binding.
  for (const blank of ['', ' , ']) {
    const blanked = credentials({ PIN_CREDENTIAL_HOSTS_RELAY_KEY: blank });
    assert.equal(permittedHost(blanked, 'relay-key', 'https://relay.example/v1'), false, JSON.stringify(blank));
  }
});

// @req INV-08 INV-12 M4-6
test('a bound credential is read for its listed hosts only; the list is comma-separated and case-insensitive', async () => {
  const bound = credentials({ PIN_CREDENTIAL_HOSTS_RELAY_KEY: ' Relay.Example, dgx-spark ' });
  assert.deepEqual(boundHosts(bound, 'relay-key'), ['relay.example', 'dgx-spark']);
  assert.equal(
    await readCredential(bound, 'relay-key', 'https://relay.example/v1'),
    'synthetic-secret-value-0123456789',
  );
  assert.equal(
    await readCredential(bound, 'relay-key', 'http://DGX-SPARK:4000/v1'),
    'synthetic-secret-value-0123456789',
  );
  await assert.rejects(readCredential(bound, 'relay-key', 'https://relay.example.attacker.test/v1'), {
    statusCode: 403,
  });
  await assert.rejects(readCredential(bound, 'relay-key', 'smtp://relay.example.'), { statusCode: 403 });
  assert.equal(permittedHost(bound, 'relay-key', 'https://user:pw@relay.example:8443/path?q=1'), true);
});

// @req INV-08 INV-12
test('the demo DeepSeek key keeps its default host, and an explicit binding replaces the default', () => {
  const defaults = credentials();
  assert.deepEqual(boundHosts(defaults, 'deepseek'), ['api.deepseek.com']);
  assert.equal(permittedHost(defaults, 'deepseek', 'https://api.deepseek.com/v1'), true);
  const proxied = credentials({ PIN_CREDENTIAL_HOSTS_DEEPSEEK: 'proxy.example' });
  assert.equal(permittedHost(proxied, 'deepseek', 'https://api.deepseek.com/v1'), false);
  assert.equal(permittedHost(proxied, 'deepseek', 'https://proxy.example/v1'), true);
});
