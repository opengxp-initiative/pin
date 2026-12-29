// Challenge tests for the admission-ticket format and verifier (docs/architecture/admission-tickets.md).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import { TicketSigner, destinationOf } from '../index.ts';
import {
  CLOCK_SKEW_SECONDS,
  NonceCache,
  baseRoute,
  checkTicketRequest,
  verifyTicket,
  type AdmissionTicketFields,
} from '../testing.ts';

const signer = new TicketSigner(generateKeyPairSync('ed25519').privateKey);
const keys = new Map([[signer.keyId, signer.publicKey]]);
const route = { ...baseRoute, endpoint: 'https://api.deepseek.com', modelId: 'deepseek-chat' };
const issue = () =>
  signer.issue({ run: 'r1', attempt: 'a1', turn: 1, reservation: 'a1', route, maxTokens: 512, maxBodyBytes: 2000 });
const fresh = (token: string, now?: () => number) => verifyTicket(token, { keys, nonces: new NonceCache(), now });
const body = (value: object) => new TextEncoder().encode(JSON.stringify(value));
const request = { host: 'api.deepseek.com', method: 'POST', path: '/chat/completions' };

// Shared with crates/pin-gateway: the same key, fields and expected token, so both verifiers agree byte for byte.
const vector = JSON.parse(
  readFileSync(new URL('../../../docs/architecture/admission-ticket-vector.json', import.meta.url), 'utf8'),
);

// @req INV-11 INV-12
test('a ticket is Ed25519 over its RFC 8785 bytes and matches the shared known-answer vector', () => {
  const seed = Buffer.from(vector.privateKeySeedHex, 'hex');
  const key = createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
    format: 'der',
    type: 'pkcs8',
  });
  const fixed = new TicketSigner(key);
  assert.equal(fixed.keyId, vector.fields.kid);
  const token = fixed.sign(vector.fields);
  assert.equal(token, vector.token);
  assert.equal(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'), vector.canonical);
  const now = () => (vector.fields.iat + 1) * 1000;
  const fields = verifyTicket(token, {
    keys: new Map([[fixed.keyId, fixed.publicKey]]),
    nonces: new NonceCache(),
    now,
  });
  assert.deepEqual(fields, vector.fields);
});

// @req INV-11 INV-12
test('tampered, foreign-key, malformed and non-canonical tickets are refused', () => {
  const token = issue();
  const [prefix, payload, signature] = token.split('.');
  const fields = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as AdmissionTicketFields;
  const raised = Buffer.from(JSON.stringify({ ...fields, maxTokens: 99999 }, null, 1)).toString('base64url');
  assert.throws(() => fresh(`${prefix}.${raised}.${signature}`), { reason: 'non-canonical' });
  // Another key holder: under its own key id the verifier does not know it; under ours the signature fails.
  const other = new TicketSigner(generateKeyPairSync('ed25519').privateKey);
  assert.throws(() => fresh(other.sign({ ...fields, kid: other.keyId, maxTokens: 99999 })), { reason: 'unknown-key' });
  assert.throws(() => fresh(other.sign({ ...fields, maxTokens: 99999 })), { reason: 'bad-signature' });
  for (const bad of [
    '',
    'pin-at1',
    `pin-at0.${payload}.${signature}`,
    `${prefix}.${payload}`,
    `${prefix}.e30.${signature}`,
  ])
    assert.throws(() => verifyTicket(bad || undefined, { keys, nonces: new NonceCache() }), {
      reason: bad ? 'malformed' : 'missing',
    });
  assert.throws(() => signer.sign({ ...fields, extra: 1 } as never), /members/);
  assert.throws(() => signer.sign({ ...fields, model: 'quote"d' }), /model/);
});

// @req INV-11 INV-12
test('expiry, not-yet-valid, clock skew, overlong validity and single use', () => {
  const token = issue();
  const fields = fresh(token);
  const at = (seconds: number) => () => seconds * 1000;
  assert.doesNotThrow(() => fresh(token, at(fields.exp + CLOCK_SKEW_SECONDS - 1)));
  assert.throws(() => fresh(token, at(fields.exp + CLOCK_SKEW_SECONDS)), { reason: 'expired' });
  assert.doesNotThrow(() => fresh(token, at(fields.iat - CLOCK_SKEW_SECONDS)));
  assert.throws(() => fresh(token, at(fields.iat - CLOCK_SKEW_SECONDS - 1)), { reason: 'not-yet-valid' });
  const long = signer.sign({ ...fields, exp: fields.iat + 3600 });
  assert.throws(() => fresh(long), { reason: 'ttl-too-long' });
  const nonces = new NonceCache();
  verifyTicket(token, { keys, nonces });
  assert.throws(() => verifyTicket(token, { keys, nonces }), { reason: 'replayed' });
  const full = new NonceCache(1);
  verifyTicket(issue(), { keys, nonces: full });
  assert.throws(() => verifyTicket(issue(), { keys, nonces: full }), { reason: 'replay-cache-full' });
});

// @req INV-11 INV-12
test('the ticket binds destination, method, path, body size, model and the output cap', () => {
  const fields = fresh(issue());
  const ok = { model: 'deepseek-chat', max_tokens: 512, stream: true, messages: [] };
  assert.doesNotThrow(() => checkTicketRequest(fields, { ...request, body: body(ok) }));
  const refused: Array<[object, object, string]> = [
    [{ host: 'attacker.example' }, ok, 'host-mismatch'],
    [{ method: 'GET' }, ok, 'method-mismatch'],
    [{ path: '/chat/completions?x=1' }, ok, 'path-mismatch'],
    [{ path: '/v1/embeddings' }, ok, 'path-mismatch'],
    [{}, { ...ok, model: 'deepseek-reasoner' }, 'model-mismatch'],
    [{}, { ...ok, max_tokens: 513 }, 'max-tokens-exceeded'],
    [{}, { ...ok, max_completion_tokens: 100000 }, 'max-tokens-exceeded'],
    [{}, { model: 'deepseek-chat', messages: [] }, 'max-tokens-missing'],
    [{}, { ...ok, n: 3 }, 'several-choices'],
    [{}, { ...ok, padding: 'x'.repeat(2000) }, 'body-too-large'],
  ];
  for (const [change, payload, reason] of refused)
    assert.throws(() => checkTicketRequest(fields, { ...request, ...change, body: body(payload) }), { reason });
  assert.throws(() => checkTicketRequest(fields, { ...request, body: new TextEncoder().encode('not json') }), {
    reason: 'body-not-json',
  });
});

// @req INV-11 INV-12 FR-37
test('request bodies: the shared cases, so the gateway and this check refuse the same bodies for the same reason', () => {
  const fields = vector.fields as AdmissionTicketFields;
  const target = { host: fields.host, method: 'POST', path: fields.path };
  const cases = vector.requestBodies as Array<{
    name: string;
    body?: string;
    bodyHex?: string;
    refusal: string | null;
  }>;
  assert.ok(cases.some(c => c.name.includes('named twice')));
  for (const { name, body, bodyHex, refusal } of cases) {
    const bytes = bodyHex === undefined ? new TextEncoder().encode(body) : Buffer.from(bodyHex, 'hex');
    const check = () => checkTicketRequest(fields, { ...target, body: bytes });
    if (refusal === null) assert.doesNotThrow(check, name);
    else assert.throws(check, { reason: refusal }, name);
  }
});

// @req INV-11 INV-12
// @req INV-11 INV-12
test('the shared request table: this verifier admits and refuses exactly what the gateway does', () => {
  const publicKey = createPublicKey({
    key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(vector.publicKeyHex, 'hex')]),
    format: 'der',
    type: 'spki',
  });
  const fields = verifyTicket(vector.token, {
    keys: new Map([[vector.fields.kid, publicKey]]),
    nonces: new NonceCache(),
    now: () => (vector.fields.iat + 1) * 1000,
  });
  for (const item of vector.requests.cases) {
    const sent = {
      host: item.host ?? fields.host,
      method: item.method ?? fields.method,
      path: item.path ?? fields.path,
      body: new TextEncoder().encode(item.body + ' '.repeat(item.padSpaces ?? 0)),
    };
    let verdict = 'ok';
    try {
      checkTicketRequest(fields, sent);
    } catch (error: any) {
      verdict = error.reason;
    }
    assert.equal(verdict, item.expect, item.name);
  }
});

// @req INV-12
test('destinations keep a non-default port and append the chat-completions path once', () => {
  assert.deepEqual(destinationOf('https://api.deepseek.com'), { host: 'api.deepseek.com', path: '/chat/completions' });
  assert.deepEqual(destinationOf('http://Host.Docker.Internal:14000/v1/'), {
    host: 'host.docker.internal:14000',
    path: '/v1/chat/completions',
  });
});
