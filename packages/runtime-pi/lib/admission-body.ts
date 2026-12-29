/**
 * Request bodies read the way the egress gateway reads them (`crates/pin-gateway/src/binding.rs`), so that
 * `checkTicketRequest` and the gateway refuse exactly the same bodies (shared cases: `requestBodies` in
 * docs/architecture/admission-ticket-vector.json):
 * - strict UTF-8 without a byte-order mark, one JSON object, no lone surrogate in any string (serde_json refuses them);
 * - every top-level member named once. `JSON.parse` silently keeps the last of two equal names, while the body is
 *   forwarded as received, and providers' parsers may keep the first: a repeated `max_tokens` could show the check one
 *   cap and the provider another;
 * - integer caps judged by their written form, as serde_json does: `1e1` or `512.0` is a number but not an integer.
 */
export type BodyRefusal = 'max-tokens-missing' | 'max-tokens-exceeded';

export interface TicketBody {
  values: Record<string, unknown>;
  /** Source text of each top-level member's value, trimmed. */
  source: Map<string, string>;
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** The body as one JSON object with unique top-level names; undefined for anything the gateway calls not JSON. */
export function readTicketBody(bytes: Uint8Array): TicketBody | undefined {
  let text: string;
  let values: unknown;
  try {
    text = utf8.decode(bytes);
    values = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!values || typeof values !== 'object' || Array.isArray(values) || !wellFormed(values)) return undefined;
  const source = topLevelMembers(text);
  return source && { values: values as Record<string, unknown>, source };
}

/** An output cap as the gateway judges it: an integer literal within 1…cap; another number exceeds; else missing. */
export function capRefusal(source: string, cap: number): BodyRefusal | undefined {
  if (!/^-?\d/.test(source)) return 'max-tokens-missing';
  if (!/^\d+$/.test(source)) return 'max-tokens-exceeded';
  const value = BigInt(source);
  return value >= 1n && value <= BigInt(cap) ? undefined : 'max-tokens-exceeded';
}

function wellFormed(value: unknown): boolean {
  if (typeof value === 'string') return !LONE_SURROGATE.test(value);
  if (Array.isArray(value)) return value.every(wellFormed);
  if (value && typeof value === 'object')
    return Object.entries(value).every(([name, member]) => wellFormed(name) && wellFormed(member));
  return true;
}

/** Top-level names and value texts of JSON text that `JSON.parse` has already accepted as an object. */
function topLevelMembers(text: string) {
  const members = new Map<string, string>();
  let at = skipSpace(text, 0) + 1;
  for (;;) {
    at = skipSpace(text, at);
    if (text[at] === '}') return members;
    if (text[at] === ',') at = skipSpace(text, at + 1);
    const nameEnd = stringEnd(text, at);
    const name = JSON.parse(text.slice(at, nameEnd)) as string;
    const valueStart = skipSpace(text, skipSpace(text, nameEnd) + 1);
    at = valueEnd(text, valueStart);
    if (members.has(name)) return undefined;
    members.set(name, text.slice(valueStart, at).trimEnd());
  }
}

function skipSpace(text: string, at: number) {
  while (' \t\n\r'.includes(text[at])) at++;
  return at;
}

/** Index after the closing quote of the string that opens at `at`. */
function stringEnd(text: string, at: number) {
  for (let i = at + 1; ; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '"') return i + 1;
  }
}

/** Index of the `,` or `}` that ends the member value starting at `at`. */
function valueEnd(text: string, at: number) {
  let depth = 0;
  for (let i = at; ; i++) {
    const c = text[i];
    if (c === '"') i = stringEnd(text, i) - 1;
    else if (depth === 0 && (c === ',' || c === '}')) return i;
    else if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') depth--;
  }
}
