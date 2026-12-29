import { createHash, randomBytes } from 'node:crypto';
import type { TsaStamp } from './trail-chain.ts';

/**
 * Minimal RFC 3161 client: builds a TimeStampReq for the SHA-256 of an anchor statement and keeps the returned token.
 * It checks the status and that the token covers our imprint and nonce. It does not validate the TSA's CMS
 * signature or certificate chain; that is done offline with `openssl ts -verify` (docs/architecture/trail-anchoring.md).
 */
export type TsaConfig = { url: URL };

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const TIMEOUT_MS = 10_000;
// DER of OID 2.16.840.1.101.3.4.2.1 (SHA-256).
const SHA256_OID = Buffer.from('0609608648016503040201', 'hex');

/** Invariant 12: the TSA host must be listed in PIN_TSA_ALLOWED_HOSTS. Plain HTTP is accepted only to loopback. */
export function tsaConfig(env: NodeJS.ProcessEnv = process.env): TsaConfig | undefined {
  if (!env.PIN_TSA_URL) return undefined;
  const url = new URL(env.PIN_TSA_URL);
  const allowed = (env.PIN_TSA_ALLOWED_HOSTS ?? '')
    .split(',')
    .map(host => host.trim().toLowerCase())
    .filter(Boolean);
  if (!allowed.includes(url.hostname.toLowerCase()))
    throw new Error('PIN_TSA_URL names a host that is not listed in PIN_TSA_ALLOWED_HOSTS');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname)))
    throw new Error('PIN_TSA_URL must use https (plain http only to a loopback relay)');
  return { url };
}

/** Never throws: a failed timestamp is recorded on the anchor, which stays signed. */
export async function timestamp(config: TsaConfig, statement: string): Promise<TsaStamp> {
  const imprint = createHash('sha256').update(statement).digest();
  const nonce = randomBytes(8);
  nonce[0] &= 0x7f; // keep the INTEGER positive
  try {
    const response = await fetch(config.url, {
      method: 'POST',
      headers: { 'content-type': 'application/timestamp-query', accept: 'application/timestamp-reply' },
      body: timeStampRequest(imprint, nonce),
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) return { url: config.url.href, error: `TSA answered HTTP ${response.status}` };
    const token = grantedToken(Buffer.from(await response.arrayBuffer()));
    if (!token.includes(imprint) || !token.includes(nonce))
      return { url: config.url.href, error: 'TSA token does not cover this anchor' };
    return { url: config.url.href, token: token.toString('base64') };
  } catch (error) {
    return { url: config.url.href, error: (error as Error).message.slice(0, 200) };
  }
}

/** Whether a stored token covers this statement's imprint (a structural check, not the TSA signature). */
export function tokenCovers(statement: string, token: string) {
  return Buffer.from(token, 'base64').includes(createHash('sha256').update(statement).digest());
}

function timeStampRequest(imprint: Buffer, nonce: Buffer) {
  const algorithm = tlv(0x30, Buffer.concat([SHA256_OID, Buffer.from([0x05, 0x00])]));
  const messageImprint = tlv(0x30, Buffer.concat([algorithm, tlv(0x04, imprint)]));
  const version = tlv(0x02, Buffer.from([1]));
  const certReq = tlv(0x01, Buffer.from([0xff]));
  return tlv(0x30, Buffer.concat([version, messageImprint, tlv(0x02, nonce), certReq]));
}

/** TimeStampResp ::= SEQUENCE { status PKIStatusInfo, timeStampToken ContentInfo OPTIONAL }. */
function grantedToken(der: Buffer) {
  const outer = readTlv(der, 0, 0x30);
  const status = readTlv(der, outer.start, 0x30);
  const code = readTlv(der, status.start, 0x02);
  const value = der.subarray(code.start, code.end).reduce((n, byte) => n * 256 + byte, 0);
  // 0 granted, 1 granted with modifications; anything else is a refusal.
  if (value > 1) throw new Error(`TSA refused the request (status ${value})`);
  if (status.end >= outer.end) throw new Error('TSA response carries no token');
  return der.subarray(status.end, readTlv(der, status.end, 0x30).end);
}

function readTlv(der: Buffer, offset: number, tag: number) {
  if (der[offset] !== tag) throw new Error('Malformed TSA response');
  let length = der[offset + 1];
  let start = offset + 2;
  if (length & 0x80) {
    const bytes = length & 0x7f;
    if (bytes > 4) throw new Error('Malformed TSA response');
    length = der.subarray(start, start + bytes).reduce((n, byte) => n * 256 + byte, 0);
    start += bytes;
  }
  if (start + length > der.length) throw new Error('Truncated TSA response');
  return { start, end: start + length };
}

/** DER tag-length-value. Exported for the local fake TSA in tests. */
export function tlv(tag: number, content: Buffer) {
  const n = content.length;
  const length: number[] = [];
  for (let rest = n; rest > 0; rest = Math.floor(rest / 256)) length.unshift(rest & 0xff);
  const header = n < 128 ? [n] : [0x80 | length.length, ...length];
  return Buffer.concat([Buffer.from([tag, ...header]), content]);
}
