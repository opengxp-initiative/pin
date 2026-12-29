import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { TestService } from './harness.ts';
import { demoScope } from '../apps/server/src/store.ts';
import { ContentCrypto, type Sealed } from '@pin/content-crypto';
import { KekRotation } from '@pin/content-crypto/rotation';
import { keyContext, loadKeyRing } from '@pin/content-crypto/keys';

/**
 * Test double of the Vault/OpenBao Transit encrypt/decrypt subset Pin uses: token header, base64 plaintext and
 * associated data, `vault:v1:` ciphertext, HTTP 400 on an authentication failure. It is not a real Vault.
 */
class FakeTransit {
  readonly token = randomBytes(16).toString('hex');
  private key = randomBytes(32);
  private server: Server = createServer((req, res) => void this.handle(req, res));
  port = 0;

  async start() {
    await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve));
    this.port = (this.server.address() as { port: number }).port;
    return this;
  }

  stop() {
    return new Promise<void>(resolve => this.server.close(() => resolve()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    const reply = (status: number, value: unknown, headers: Record<string, string> = {}) =>
      res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(value));
    if (req.url?.startsWith('/v1/redirect/'))
      return reply(307, {}, { location: `http://127.0.0.1:${this.port}/v1/transit/encrypt/pin` });
    if (req.headers['x-vault-token'] !== this.token) return reply(403, { errors: ['permission denied'] });
    const aad = Buffer.from(body.associated_data ?? '', 'base64');
    try {
      if (req.url === '/v1/transit/encrypt/pin') return reply(200, { data: { ciphertext: this.encrypt(body, aad) } });
      if (req.url === '/v1/transit/decrypt/pin') return reply(200, { data: { plaintext: this.decrypt(body, aad) } });
      return reply(404, { errors: ['no handler'] });
    } catch {
      return reply(400, { errors: ['cipher: message authentication failed'] });
    }
  }

  private encrypt(body: { plaintext: string }, aad: Buffer) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv).setAAD(aad);
    const ct = Buffer.concat([cipher.update(Buffer.from(body.plaintext, 'base64')), cipher.final()]);
    return 'vault:v1:' + Buffer.concat([iv, ct, cipher.getAuthTag()]).toString('base64');
  }

  private decrypt(body: { ciphertext: string }, aad: Buffer) {
    const raw = Buffer.from(body.ciphertext.replace(/^vault:v1:/, ''), 'base64');
    const decipher = createDecipheriv('aes-256-gcm', this.key, raw.subarray(0, 12)).setAAD(aad);
    decipher.setAuthTag(raw.subarray(raw.length - 16));
    return Buffer.concat([decipher.update(raw.subarray(12, raw.length - 16)), decipher.final()]).toString('base64');
  }
}

async function transitEnv(kms: FakeTransit, dir: string, extra: Record<string, string> = {}) {
  const tokenFile = join(dir, 'kms-token');
  await writeFile(tokenFile, kms.token + '\n', { mode: 0o600 });
  return {
    PIN_CONTENT_KEY_PROVIDER: 'transit',
    PIN_CONTENT_KMS_URL: `http://127.0.0.1:${kms.port}`,
    PIN_CONTENT_KMS_ALLOWED_HOSTS: '127.0.0.1',
    PIN_CONTENT_KMS_KEY: 'pin',
    PIN_CONTENT_KMS_TOKEN_FILE: tokenFile,
    ...extra,
  };
}

// @req FR-14 INV-12 M4-6
test('the transit provider is configured only with an allowlisted host, https or loopback, and a token file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pin-kms-'));
  const kms = await new FakeTransit().start();
  try {
    const env = await transitEnv(kms, dir);
    assert.equal((await loadKeyRing(env)).activeId, 'transit:transit/pin');
    const refuse = (patch: Record<string, string | undefined>, pattern: RegExp) =>
      assert.rejects(loadKeyRing({ ...env, ...patch }), pattern);
    await refuse({ PIN_CONTENT_KMS_ALLOWED_HOSTS: 'vault.example.com' }, /not listed in PIN_CONTENT_KMS_ALLOWED_HOSTS/);
    await refuse({ PIN_CONTENT_KMS_ALLOWED_HOSTS: undefined }, /not listed/);
    await refuse(
      { PIN_CONTENT_KMS_URL: 'http://vault.example.com:8200', PIN_CONTENT_KMS_ALLOWED_HOSTS: 'vault.example.com' },
      /must use https/,
    );
    await refuse({ PIN_CONTENT_KMS_URL: 'https://user:pw@127.0.0.1' }, /must not contain credentials/);
    await refuse({ PIN_CONTENT_KMS_URL: undefined }, /PIN_CONTENT_KMS_URL must be/);
    await refuse({ PIN_CONTENT_KMS_KEY: '../sys' }, /must name the Transit key/);
    await refuse({ PIN_CONTENT_KMS_TOKEN_FILE: undefined }, /TOKEN_FILE is required/);
    await refuse({ PIN_CONTENT_KEY_PROVIDER: 'aws' }, /must be "file" or "transit"/);
  } finally {
    await kms.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

// @req FR-14 INV-08
test('rotation moves file-wrapped keys into the KMS; a wrong token, swapped key, redirect or outage fails closed', async () => {
  const service = await TestService.start();
  const dir = await mkdtemp(join(tmpdir(), 'pin-kms-'));
  const kms = await new FakeTransit().start();
  try {
    const sealed = new Map<string, Sealed>();
    for (const cid of ['conv-a', 'conv-b', 'conv-c'])
      sealed.set(cid, await service.c.store.content!.seal({ cid }, demoScope, cid));
    const env = await transitEnv(kms, dir, { PIN_CONTENT_KEK_FILE: process.env.PIN_CONTENT_KEK_FILE! });
    const migrating = await loadKeyRing(env);
    assert.equal(migrating.ids.length, 2, 'the file KEK stays as an unwrap-only key');
    const result = await new KekRotation(service.c.store, migrating).rotate();
    assert.deepEqual(result.workspaces, [{ workspace: 'demo', rewrapped: 3, remaining: 0 }]);

    const rows = (await service.c.store.pool.query('SELECT conversation_id,kek_id,wrapped_dek FROM content_keys')).rows;
    assert.ok(rows.every(r => r.kek_id === 'transit:transit/pin' && r.wrapped_dek.toString().startsWith('vault:v1:')));
    const kmsOnly = await loadKeyRing({ ...env, PIN_CONTENT_KEK_FILE: undefined });
    const crypto = new ContentCrypto(service.c.store.pool, kmsOnly);
    await crypto.verify();
    for (const [cid, value] of sealed)
      assert.deepEqual(await crypto.open(value, 'demo'), { erased: false, value: { cid } });

    const provider = kmsOnly.active;
    const [a, b] = rows;
    await assert.rejects(
      provider.unwrap(a.wrapped_dek, keyContext('demo', b.conversation_id)),
      /refused decrypt \(HTTP 400\)/,
      'a wrapped key bound to one conversation does not open for another',
    );
    await writeFile(env.PIN_CONTENT_KMS_TOKEN_FILE, 'wrong-token');
    await assert.rejects(
      new ContentCrypto(service.c.store.pool, kmsOnly).open(sealed.get('conv-a')!, 'demo'),
      /refused decrypt \(HTTP 403\)/,
    );
    await writeFile(env.PIN_CONTENT_KMS_TOKEN_FILE, kms.token);
    const redirecting = await loadKeyRing({
      ...env,
      PIN_CONTENT_KEK_FILE: undefined,
      PIN_CONTENT_KMS_MOUNT: 'redirect',
    });
    await assert.rejects(redirecting.wrap(randomBytes(32), 'x'), /cannot be reached/);
    await kms.stop();
    await assert.rejects(provider.unwrap(a.wrapped_dek, keyContext('demo', a.conversation_id)), /cannot be reached/);
  } finally {
    await kms.stop().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
    await service.close();
  }
});
