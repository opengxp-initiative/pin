import { createHash, createPublicKey, randomBytes, sign, verify, type KeyObject } from 'node:crypto';
import type { ResolvedModelRoute } from '@pin/core';
// The one canonicalisation import for tickets: RFC 8785 text from packages/core (fix/evidence-canonical-json).
import { canonicalJson as jcs } from '@pin/core';
import { capRefusal, readTicketBody } from './admission-body.ts';

/**
 * Admission tickets (docs/architecture/admission-tickets.md): the server signs one per admitted model attempt, after
 * the budget reservation; whoever dispatches presents it, and the egress gateway forwards only ticketed requests.
 */
export const TICKET_HEADER = 'pin-admission-ticket';
export const TICKET_PREFIX = 'pin-at1';
export const TICKET_TTL_SECONDS = 30;
/** Longest validity a verifier accepts, whatever the issuer wrote. */
export const TICKET_MAX_TTL_SECONDS = 120;
export const CLOCK_SKEW_SECONDS = 5;
const MAX_TOKEN_LENGTH = 4096;

export interface AdmissionTicketFields {
  v: 1;
  kid: string;
  run: string;
  attempt: string;
  turn: number;
  /** Budget reservation id (the attempt id for priced routes); null when the route charges no budget. */
  reservation: string | null;
  route: string;
  revision: string;
  provider: string;
  model: string;
  host: string;
  method: 'POST';
  path: string;
  maxTokens: number;
  maxBodyBytes: number;
  iat: number;
  exp: number;
  nonce: string;
}

export type TicketFailure =
  | 'missing'
  | 'malformed'
  | 'non-canonical'
  | 'unknown-key'
  | 'bad-signature'
  | 'not-yet-valid'
  | 'expired'
  | 'ttl-too-long'
  | 'replayed'
  | 'replay-cache-full';

export class TicketError extends Error {
  constructor(readonly reason: TicketFailure | RequestFailure) {
    super(`Admission ticket refused: ${reason}`);
  }
}

export type RequestFailure =
  | 'host-mismatch'
  | 'method-mismatch'
  | 'path-mismatch'
  | 'body-too-large'
  | 'body-not-json'
  | 'model-mismatch'
  | 'max-tokens-missing'
  | 'max-tokens-exceeded'
  | 'several-choices';

export interface TicketIssue {
  run: string;
  attempt: string;
  turn: number;
  reservation: string | null;
  route: ResolvedModelRoute;
  maxTokens: number;
  maxBodyBytes: number;
}

/** Signs tickets with one Ed25519 key. Used by the server issuer and by the runtime tests. */
export class TicketSigner {
  readonly publicKey: KeyObject;
  readonly keyId: string;

  constructor(
    private readonly privateKey: KeyObject,
    private readonly ttlSeconds = TICKET_TTL_SECONDS,
  ) {
    if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('Admission ticket key must be Ed25519');
    this.publicKey = createPublicKey(privateKey);
    this.keyId = ticketKeyId(this.publicKey);
  }

  issue(request: TicketIssue, nowMs = Date.now()) {
    const iat = Math.floor(nowMs / 1000);
    const { host, path } = destinationOf(request.route.endpoint);
    return this.sign({
      v: 1,
      kid: this.keyId,
      run: request.run,
      attempt: request.attempt,
      turn: request.turn,
      reservation: request.reservation,
      route: request.route.route,
      revision: request.route.revisionId,
      provider: request.route.providerProfile,
      model: request.route.modelId,
      host,
      method: 'POST',
      path,
      maxTokens: request.maxTokens,
      maxBodyBytes: request.maxBodyBytes,
      iat,
      exp: iat + this.ttlSeconds,
      nonce: randomBytes(16).toString('base64url'),
    });
  }

  /** Exposed for challenge tests that need a ticket with chosen fields. */
  sign(fields: AdmissionTicketFields) {
    requireDomain(fields);
    const payload = Buffer.from(jcs(fields), 'utf8');
    const signature = sign(null, payload, this.privateKey);
    return `${TICKET_PREFIX}.${payload.toString('base64url')}.${signature.toString('base64url')}`;
  }
}

/** Single-use memory: a nonce is burned at its first authenticated presentation and kept until it cannot verify. */
export class NonceCache {
  private readonly seen = new Map<string, number>();
  constructor(private readonly capacity = 100_000) {}

  consume(nonce: string, exp: number, nowMs: number) {
    this.prune(nowMs);
    if (this.seen.has(nonce)) throw new TicketError('replayed');
    if (this.seen.size >= this.capacity) throw new TicketError('replay-cache-full');
    this.seen.set(nonce, (exp + CLOCK_SKEW_SECONDS) * 1000);
  }

  private prune(nowMs: number) {
    for (const [nonce, until] of this.seen) if (until <= nowMs) this.seen.delete(nonce);
  }
}

export interface TicketVerifier {
  keys: Map<string, KeyObject>;
  nonces: NonceCache;
  now?: () => number;
}

/** Signature, canonical form, schema, time window and single use. Throws TicketError with the reason. */
export function verifyTicket(token: string | undefined, verifier: TicketVerifier): AdmissionTicketFields {
  if (!token) throw new TicketError('missing');
  const { payload, signature } = splitToken(token);
  const fields = parseFields(payload);
  const key = verifier.keys.get(fields.kid);
  if (!key) throw new TicketError('unknown-key');
  if (!verify(null, payload, key, signature)) throw new TicketError('bad-signature');
  const nowMs = (verifier.now ?? Date.now)();
  requireWindow(fields, nowMs / 1000);
  verifier.nonces.consume(fields.nonce, fields.exp, nowMs);
  return fields;
}

/** The request the ticket admits: destination, method, path, body size and the caps inside the body. */
export function checkTicketRequest(
  fields: AdmissionTicketFields,
  request: { host: string; method: string; path: string; body: Uint8Array },
) {
  if (request.host.toLowerCase() !== fields.host) throw new TicketError('host-mismatch');
  if (request.method.toUpperCase() !== fields.method) throw new TicketError('method-mismatch');
  if (request.path !== fields.path) throw new TicketError('path-mismatch');
  if (request.body.byteLength > fields.maxBodyBytes) throw new TicketError('body-too-large');
  // Read exactly as the gateway reads it (admission-body.ts): unique top-level names, integer caps by written form.
  const body = readTicketBody(request.body);
  if (!body) throw new TicketError('body-not-json');
  if (body.values.model !== fields.model) throw new TicketError('model-mismatch');
  const maxTokens = body.source.get('max_tokens');
  if (maxTokens === undefined) throw new TicketError('max-tokens-missing');
  for (const cap of [maxTokens, body.source.get('max_completion_tokens')]) {
    const refusal = cap === undefined ? undefined : capRefusal(cap, fields.maxTokens);
    if (refusal) throw new TicketError(refusal);
  }
  const n = body.source.get('n');
  if (n !== undefined && n !== '1') throw new TicketError('several-choices');
}

/** Host (with a non-default port) and chat-completions path of an approved route endpoint. */
export function destinationOf(endpoint: string) {
  const url = new URL(endpoint);
  return { host: url.host.toLowerCase(), path: `${url.pathname.replace(/\/$/, '')}/chat/completions` };
}

/** First 16 hex characters of SHA-256 over the SPKI DER, as for Trail anchor keys. */
export function ticketKeyId(publicKey: KeyObject) {
  const der = publicKey.export({ type: 'spki', format: 'der' });
  return createHash('sha256').update(der).digest('hex').slice(0, 16);
}

function splitToken(token: string) {
  const parts = token.length <= MAX_TOKEN_LENGTH ? token.split('.') : [];
  if (parts.length !== 3 || parts[0] !== TICKET_PREFIX) throw new TicketError('malformed');
  const [, payload, signature] = parts.map(part => Buffer.from(part, 'base64url'));
  if (signature.length !== 64 || !payload.length) throw new TicketError('malformed');
  return { payload, signature };
}

function parseFields(payload: Buffer): AdmissionTicketFields {
  let fields: AdmissionTicketFields;
  try {
    fields = JSON.parse(payload.toString('utf8'));
    requireDomain(fields);
  } catch {
    throw new TicketError('malformed');
  }
  // Signed bytes must be the canonical form, so a ticket has exactly one byte encoding.
  if (jcs(fields) !== payload.toString('utf8')) throw new TicketError('non-canonical');
  return fields;
}

function requireWindow(fields: AdmissionTicketFields, now: number) {
  if (fields.exp <= fields.iat || fields.exp - fields.iat > TICKET_MAX_TTL_SECONDS)
    throw new TicketError('ttl-too-long');
  if (now + CLOCK_SKEW_SECONDS < fields.iat) throw new TicketError('not-yet-valid');
  if (now - CLOCK_SKEW_SECONDS >= fields.exp) throw new TicketError('expired');
}

const TEXT = /^[\x20-\x21\x23-\x5b\x5d-\x7e]{1,256}$/;
const shape: Record<keyof AdmissionTicketFields, 'text' | 'int' | 'text-or-null' | 'one' | 'post'> = {
  v: 'one',
  kid: 'text',
  run: 'text',
  attempt: 'text',
  turn: 'int',
  reservation: 'text-or-null',
  route: 'text',
  revision: 'text',
  provider: 'text',
  model: 'text',
  host: 'text',
  method: 'post',
  path: 'text',
  maxTokens: 'int',
  maxBodyBytes: 'int',
  iat: 'int',
  exp: 'int',
  nonce: 'text',
};

/** Exact member set; printable ASCII without quote or backslash; positive safe integers. Refused otherwise. */
function requireDomain(fields: AdmissionTicketFields) {
  const record = fields as unknown as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== Object.keys(shape).length || keys.some(key => !(key in shape)))
    throw new TypeError('Admission ticket members do not match version 1');
  for (const [key, kind] of Object.entries(shape)) if (!fits(record[key], kind)) throw new TypeError(`Ticket ${key}`);
}

function fits(value: unknown, kind: (typeof shape)[keyof typeof shape]) {
  if (kind === 'one') return value === 1;
  if (kind === 'post') return value === 'POST';
  if (kind === 'int') return Number.isSafeInteger(value) && (value as number) >= 0;
  if (kind === 'text-or-null' && value === null) return true;
  return typeof value === 'string' && TEXT.test(value);
}
