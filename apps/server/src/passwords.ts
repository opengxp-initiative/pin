import { randomBytes, scrypt, scryptSync, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import type { RecordData } from './store.ts';

/**
 * Password hashes. Current format: `$scrypt$ln=16,r=8,p=2$<salt>$<hash>` (base64), self-describing so the cost can
 * rise again. N=2^16, r=8, p=2 is one of OWASP's equivalent scrypt settings to N=2^17, p=1 at half the memory:
 * 64 MiB per hash instead of 128 MiB, and at most two hashes run at once, so a burst of sign-ins costs 128 MiB of a
 * 1.5 GiB app container. Legacy records hold a hex hash with N=2^14 and a separate `salt`; they are verified as such
 * and rehashed on the next successful sign-in.
 */
const current = { ln: 16, r: 8, p: 2 };
const legacy = { ln: 14, r: 8, p: 1 };
const keyLength = 64;
const prefix = '$scrypt$';
const parallel = 2;

type Params = typeof current;
type Stored = { params: Params; salt: Buffer; hash: Buffer };

/** Verifies, never throws on a malformed record. Unknown accounts are checked against a dummy so timing matches. */
export async function verifyPassword(user: RecordData | undefined, password: string) {
  const stored = parse(user);
  const target = stored ?? (await dummy());
  const computed = await derive(password, target.salt, target.params);
  const valid = Boolean(stored) && computed.length === target.hash.length && timingSafeEqual(computed, target.hash);
  return { valid, outdated: valid && !isCurrent(user!) };
}

export async function hashPassword(password: string) {
  const salt = randomBytes(16);
  return format(salt, await derive(password, salt, current));
}

/** Account creation (bootstrap, new workspaces, test fixtures) is rare and administrator-only, so it may block. */
export function hashPasswordSync(password: string) {
  const salt = randomBytes(16);
  return format(salt, scryptSync(password, salt, keyLength, options(current)));
}

export const isCurrent = (user: RecordData) => typeof user.password === 'string' && user.password.startsWith(prefix);

function parse(user: RecordData | undefined): Stored | undefined {
  const value = user?.password;
  if (typeof value !== 'string' || !value) return undefined;
  if (!value.startsWith(prefix))
    return typeof user!.salt === 'string'
      ? { params: legacy, salt: Buffer.from(user!.salt), hash: Buffer.from(value, 'hex') }
      : undefined;
  const [, , settings, salt, hash] = value.split('$');
  const fields = new Map((settings ?? '').split(',').map(kv => kv.split('=') as [string, string]));
  const params = { ln: Number(fields.get('ln')), r: Number(fields.get('r')), p: Number(fields.get('p')) };
  if (![params.ln, params.r, params.p].every(Number.isInteger) || !salt || !hash) return undefined;
  return { params, salt: Buffer.from(salt, 'base64'), hash: Buffer.from(hash, 'base64') };
}

function format(salt: Buffer, hash: Buffer) {
  const { ln, r, p } = current;
  return `${prefix}ln=${ln},r=${r},p=${p}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

let dummyHash: Promise<Stored> | undefined;
function dummy() {
  dummyHash ??= hashPassword(randomBytes(16).toString('hex')).then(value => parse({ password: value })!);
  return dummyHash;
}

const options = (p: Params): ScryptOptions => ({ N: 2 ** p.ln, r: p.r, p: p.p, maxmem: 160 * 2 ** p.ln * p.r });

/** Runs scrypt off the event loop, at most `parallel` at a time; the rest of the thread pool stays free for I/O. */
const queue: (() => void)[] = [];
let running = 0;
async function derive(password: string, salt: Buffer, params: Params): Promise<Buffer> {
  if (running < parallel) running++;
  else await new Promise<void>(resolve => queue.push(resolve));
  try {
    return await new Promise((resolve, reject) =>
      scrypt(password, salt, keyLength, options(params), (error, key) => (error ? reject(error) : resolve(key))),
    );
  } finally {
    // Hand the slot straight to the next waiter, so a new caller cannot slip in between.
    const next = queue.shift();
    if (next) next();
    else running--;
  }
}
