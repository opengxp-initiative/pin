/**
 * RFC 8785 (JSON Canonicalization Scheme) text of a value: object members sorted by the UTF-16 code units of their
 * names, no whitespace, ECMAScript number and string serialisation. Digests are taken over this text because jsonb,
 * clients and JSON.stringify do not keep key order. Members that JSON.stringify drops (undefined, functions,
 * symbols) are dropped here too and `toJSON` (Date) is honoured, so the text describes the JSON that travels.
 * Values with no JSON form (NaN, Infinity, BigInt, lone surrogates) are refused rather than coerced.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'string') return canonicalString(value);
  if (typeof value === 'number') return canonicalNumber(value);
  if (typeof value === 'bigint') throw new TypeError('BigInt is not a JSON value');
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(isMember(item) ? item : null)).join(',')}]`;
  if (typeof value === 'object') return hasToJson(value) ? canonicalJson(value.toJSON()) : canonicalObject(value);
  return 'null';
}

/** Never part of a confirmation binding: the reason may be typed after confirming, and the rest is the proof itself. */
const unbound = ['reason', 'password', 'proof'];

/**
 * SHA-256 (hex) of an administrator change's request body, without reason and proof. The web client computes it
 * before asking the identity provider and the server recomputes it from the body it received, so a step-up ticket
 * authorises this content only. The JSON round trip makes both sides hash what actually travels.
 */
export async function adminBodyDigest(body: Record<string, unknown> | undefined): Promise<string> {
  const sent = JSON.parse(JSON.stringify(body ?? {})) as Record<string, unknown>;
  for (const key of unbound) delete sent[key];
  const bytes = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalJson(sent)));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
}

function canonicalObject(value: object) {
  const record = value as Record<string, unknown>;
  const members = Object.keys(record)
    .filter(key => isMember(record[key]))
    .sort(byCodeUnits)
    .map(key => `${canonicalString(key)}:${canonicalJson(record[key])}`);
  return `{${members.join(',')}}`;
}

/** JSON.stringify escapes exactly as RFC 8785 section 3.2.2.2 lists; a lone surrogate has no UTF-8 form and is refused. */
function canonicalString(value: string) {
  if (LONE_SURROGATE.test(value)) throw new TypeError('Lone surrogate in a string is not well-formed Unicode');
  return JSON.stringify(value);
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** JSON.stringify follows ES Number::toString, which RFC 8785 section 3.2.2.3 adopts; NaN and Infinity have no JSON form. */
function canonicalNumber(value: number) {
  if (!Number.isFinite(value)) throw new TypeError('NaN and Infinity are not JSON values');
  return JSON.stringify(value);
}

/** `<` on strings compares UTF-16 code units, the order RFC 8785 section 3.2.3 requires. */
const byCodeUnits = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const isMember = (value: unknown) => value !== undefined && typeof value !== 'function' && typeof value !== 'symbol';

const hasToJson = (value: object): value is { toJSON(): unknown } =>
  typeof (value as { toJSON?: unknown }).toJSON === 'function';
