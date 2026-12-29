import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Standard Webhooks (standardwebhooks.com) signing. The signed content is `<webhook-id>.<webhook-timestamp>.<body>`,
 * the signature header is space-separated `v1,<base64 HMAC-SHA256>` entries, and the secret is `whsec_` + base64.
 * Several entries let a receiver accept either secret while one is being rotated.
 */
export const SECRET_PREFIX = 'whsec_';
export const TOLERANCE_SECONDS = 300;

export const newSecret = () => SECRET_PREFIX + randomBytes(32).toString('base64');

/** Subscriptions created before this format hold a bare string; it keeps signing as a raw UTF-8 key until rotated. */
const keyOf = (secret: string) =>
  secret.startsWith(SECRET_PREFIX) ? Buffer.from(secret.slice(SECRET_PREFIX.length), 'base64') : Buffer.from(secret);

const entry = (secret: string, id: string, timestamp: string, body: string) =>
  'v1,' + createHmac('sha256', keyOf(secret)).update(`${id}.${timestamp}.${body}`).digest('base64');

export const signatureHeader = (secrets: string[], id: string, timestamp: string, body: string) =>
  secrets.map(secret => entry(secret, id, timestamp, body)).join(' ');

/** True when any header entry matches any secret and the timestamp is within the tolerance. */
export function verifySignature(
  secrets: string[],
  headers: { id: string; timestamp: string; signature: string },
  body: string,
  now = Date.now(),
): boolean {
  const age = Math.abs(now / 1000 - Number(headers.timestamp));
  if (!headers.id || !headers.timestamp || !(age <= TOLERANCE_SECONDS)) return false;
  const given = headers.signature.split(' ');
  return secrets.some(secret => {
    const expected = Buffer.from(entry(secret, headers.id, headers.timestamp, body));
    return given.some(candidate => {
      const actual = Buffer.from(candidate);
      return actual.length === expected.length && timingSafeEqual(actual, expected);
    });
  });
}

type Rotating = { secret: string; previousSecrets?: { secret: string; expiresAt: number }[] };

/** The secrets a subscription signs with now: the current one plus any previous one still inside its overlap. */
export function signingSecrets(subscription: Rotating, now = Date.now()) {
  const overlap = (subscription.previousSecrets ?? []).filter(p => p.expiresAt > now).map(p => p.secret);
  return [subscription.secret, ...overlap];
}
