import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Verifies a Pin webhook delivery. Pin follows Standard Webhooks (standardwebhooks.com): the headers are
 * `webhook-id`, `webhook-timestamp` and `webhook-signature`, and the signature is `v1,<base64 HMAC-SHA256>` over
 * `<id>.<timestamp>.<raw body>` keyed with the base64 part of the `whsec_` secret. During a rotation the header
 * carries one entry per active secret, so pass every secret you hold. Verify the raw request body, not re-serialised JSON.
 * Deliveries are at-least-once: deduplicate on `webhook-id`, which is the same on every retry.
 */
export const WEBHOOK_TOLERANCE_SECONDS = 300;

export type WebhookHeaders = Record<string, string | string[] | undefined>;

const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) ?? '';

export function verifyWebhook(
  secrets: string[],
  headers: WebhookHeaders,
  rawBody: string,
  now = Date.now(),
): { id: string } {
  const id = first(headers['webhook-id']);
  const timestamp = first(headers['webhook-timestamp']);
  const signatures = first(headers['webhook-signature']).split(' ');
  const age = Math.abs(now / 1000 - Number(timestamp));
  if (!id || !(age <= WEBHOOK_TOLERANCE_SECONDS)) throw new Error('Webhook id or timestamp is missing or too old');
  const matches = secrets.some(secret => {
    const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
    const expected = Buffer.from(
      'v1,' + createHmac('sha256', key).update(`${id}.${timestamp}.${rawBody}`).digest('base64'),
    );
    return signatures.some(entry => entry.length === expected.length && timingSafeEqual(Buffer.from(entry), expected));
  });
  if (!matches) throw new Error('Webhook signature does not match');
  return { id };
}
