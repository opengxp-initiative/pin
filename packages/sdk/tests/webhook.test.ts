import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { verifyWebhook } from '../webhook.ts';

const secret = 'whsec_' + Buffer.from('0123456789abcdef0123456789abcdef').toString('base64');
const other = 'whsec_' + Buffer.from('fedcba9876543210fedcba9876543210').toString('base64');
const sign = (whsec: string, id: string, ts: string, body: string) =>
  'v1,' +
  createHmac('sha256', Buffer.from(whsec.slice(6), 'base64'))
    .update(`${id}.${ts}.${body}`)
    .digest('base64');
const now = Date.now();
const ts = String(Math.floor(now / 1000));
const body = '{"type":"run.completed"}';
const headers = (signature: string) => ({
  'webhook-id': 'msg_1',
  'webhook-timestamp': ts,
  'webhook-signature': signature,
});

// @req FR-20
test('accepts a valid signature, including one of several during rotation', () => {
  assert.deepEqual(verifyWebhook([secret], headers(sign(secret, 'msg_1', ts, body)), body, now), { id: 'msg_1' });
  const rotating = `${sign(other, 'msg_1', ts, body)} ${sign(secret, 'msg_1', ts, body)}`;
  assert.deepEqual(verifyWebhook([secret], headers(rotating), body, now), { id: 'msg_1' });
});

// @req FR-20
test('rejects a tampered body, a wrong secret and a stale timestamp', () => {
  const good = headers(sign(secret, 'msg_1', ts, body));
  assert.throws(() => verifyWebhook([secret], good, body + ' ', now), /signature/);
  assert.throws(() => verifyWebhook([other], good, body, now), /signature/);
  assert.throws(() => verifyWebhook([secret], good, body, now + 10 * 60_000), /too old/);
  assert.throws(() => verifyWebhook([secret], {}, body, now), /too old/);
});
