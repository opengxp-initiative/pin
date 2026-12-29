import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';

/**
 * One key-encryption key (KEK) that wraps and unwraps per-conversation data keys (DEKs). The KEK never reaches the
 * database. `FileKeyProvider` is the default; `TransitKeyProvider` keeps the KEK inside a customer KMS. Any other KMS
 * (AWS KMS, Azure Key Vault, a PKCS#11 HSM) implements the same three members: `wrap` and `unwrap` become its
 * Encrypt/Decrypt calls with `context` as the encryption context, and `id` is a stable, non-secret fingerprint.
 */
export interface KeyProvider {
  readonly id: string;
  wrap(dek: Buffer, context: string): Promise<Buffer>;
  unwrap(wrapped: Buffer, context: string): Promise<Buffer>;
}

/**
 * The KEKs this server holds: one active KEK that wraps every new data key, and older KEKs kept only to unwrap keys
 * that rotation has not moved yet. Each wrapped key stores the id of the KEK that wrapped it, so unwrap never guesses.
 */
export class KeyRing {
  private byId = new Map<string, KeyProvider>();

  constructor(
    readonly active: KeyProvider,
    readonly previous: KeyProvider[] = [],
  ) {
    for (const provider of [active, ...previous]) {
      if (this.byId.has(provider.id)) throw keyError(`KEK ${provider.id} is configured twice; list each KEK once`);
      this.byId.set(provider.id, provider);
    }
  }

  get activeId() {
    return this.active.id;
  }

  get ids() {
    return [...this.byId.keys()];
  }

  holds(kekId: string) {
    return this.byId.has(kekId);
  }

  wrap(dek: Buffer, context: string) {
    return this.active.wrap(dek, context);
  }

  unwrap(wrapped: Buffer, kekId: string, context: string) {
    const provider = this.byId.get(kekId);
    if (!provider)
      throw keyError(
        `A content key is wrapped by KEK ${kekId}, which this server does not hold; list it in PIN_CONTENT_KEK_PREVIOUS_FILES`,
      );
    return provider.unwrap(wrapped, context);
  }
}

const KEK_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

export class FileKeyProvider implements KeyProvider {
  readonly id: string;

  constructor(private kek: Buffer) {
    this.id = fileKekId(kek);
  }

  async wrap(dek: Buffer, context: string) {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.kek, iv);
    cipher.setAAD(Buffer.from(context));
    return Buffer.concat([iv, cipher.update(dek), cipher.final(), cipher.getAuthTag()]);
  }

  async unwrap(wrapped: Buffer, context: string) {
    if (wrapped.length < IV_BYTES + TAG_BYTES) throw keyError('Wrapped content key is malformed');
    const decipher = createDecipheriv('aes-256-gcm', this.kek, wrapped.subarray(0, IV_BYTES));
    decipher.setAAD(Buffer.from(context));
    decipher.setAuthTag(wrapped.subarray(wrapped.length - TAG_BYTES));
    try {
      return Buffer.concat([decipher.update(wrapped.subarray(IV_BYTES, wrapped.length - TAG_BYTES)), decipher.final()]);
    } catch {
      throw keyError('Content key cannot be unwrapped: the content KEK does not match this database');
    }
  }
}

/**
 * Builds the key ring from the environment. Startup fails here, before any database work, when a KEK is missing or
 * malformed. `PIN_CONTENT_KEY_PROVIDER` selects the active KEK: `file` (default, `PIN_CONTENT_KEK_FILE`) or `transit`
 * (a Vault/OpenBao Transit key). `PIN_CONTENT_KEK_PREVIOUS_FILES` lists older KEK files, comma-separated, unwrap only.
 */
export async function loadKeyRing(env: NodeJS.ProcessEnv = process.env): Promise<KeyRing> {
  const kind = env.PIN_CONTENT_KEY_PROVIDER ?? 'file';
  const previous = await Promise.all(
    listed(env.PIN_CONTENT_KEK_PREVIOUS_FILES).map(path => readKekFile(path, 'PIN_CONTENT_KEK_PREVIOUS_FILES')),
  );
  if (kind === 'file') return new KeyRing(await readKekFile(requiredFile(env), 'PIN_CONTENT_KEK_FILE'), previous);
  if (kind === 'transit') {
    // A file KEK still set beside the KMS is unwrap-only: moving to the KMS is a rotation away from it.
    const file = env.PIN_CONTENT_KEK_FILE ? [await readKekFile(env.PIN_CONTENT_KEK_FILE, 'PIN_CONTENT_KEK_FILE')] : [];
    return new KeyRing(await loadTransitProvider(env), [...file, ...previous]);
  }
  throw keyError(`PIN_CONTENT_KEY_PROVIDER must be "file" or "transit", not "${kind}"`);
}

/** Non-secret fingerprint of a file KEK. `deploy/escrow-kek.sh` computes the same value for the escrow copy. */
export const fileKekId = (kek: Buffer) =>
  'file:' + createHash('sha256').update('pin-kek-id').update(kek).digest('hex').slice(0, 12);

function requiredFile(env: NodeJS.ProcessEnv) {
  if (env.PIN_CONTENT_KEK_FILE) return env.PIN_CONTENT_KEK_FILE;
  throw keyError('PIN_CONTENT_KEK_FILE is required: point it at the content key-encryption key file (32 random bytes)');
}

/** A KEK file holds 32 raw bytes, or 64 hex characters. */
async function readKekFile(path: string, variable: string) {
  const raw = await readFile(path).catch(() => {
    throw keyError(`${variable} cannot be read; create it with scripts/init-demo.mjs or deploy/local-dev-db.sh`);
  });
  const text = raw.toString('latin1').trim();
  const kek = /^[0-9a-f]{64}$/i.test(text) ? Buffer.from(text, 'hex') : raw;
  if (kek.length !== KEK_BYTES) throw keyError(`${variable} must hold exactly ${KEK_BYTES} random bytes`);
  return new FileKeyProvider(kek);
}

const listed = (value: string | undefined) =>
  (value ?? '')
    .split(',')
    .map(item => item.trim())
    .filter(Boolean);

export const keyError = (message: string) => Object.assign(new Error(message), { statusCode: 500 });

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const NAME = /^[A-Za-z0-9_.-]+$/;
const DEK_BYTES = 32;
const TIMEOUT_MS = 10_000;

/**
 * Optional customer KMS: the HashiCorp Vault / OpenBao Transit API over plain HTTPS, with no SDK. The KEK never leaves
 * the KMS; wrap and unwrap are Transit `encrypt` and `decrypt` calls with the key context as associated data, so the
 * Transit key must be an AEAD type (aes256-gcm96, the default). The token file is read on every call, so a Vault Agent
 * sink that renews it works without a restart. Errors never echo the KMS response body.
 */
export class TransitKeyProvider implements KeyProvider {
  readonly id: string;

  constructor(
    private base: URL,
    private mount: string,
    private key: string,
    private tokenFile: string,
  ) {
    // The id names the key, not the host: moving the KMS behind a new address does not require a rewrap.
    this.id = `transit:${mount}/${key}`;
  }

  async wrap(dek: Buffer, context: string) {
    const data = await this.call('encrypt', { plaintext: dek.toString('base64'), associated_data: base64(context) });
    if (typeof data?.ciphertext !== 'string') throw keyError('The content KMS returned no ciphertext');
    return Buffer.from(data.ciphertext, 'utf8');
  }

  async unwrap(wrapped: Buffer, context: string) {
    const data = await this.call('decrypt', { ciphertext: wrapped.toString('utf8'), associated_data: base64(context) });
    const dek = typeof data?.plaintext === 'string' ? Buffer.from(data.plaintext, 'base64') : Buffer.alloc(0);
    if (dek.length !== DEK_BYTES) throw keyError('The content KMS returned a malformed content key');
    return dek;
  }

  private async call(operation: 'encrypt' | 'decrypt', body: Record<string, string>) {
    const token = (await readFile(this.tokenFile, 'utf8').catch(() => '')).trim();
    if (!token) throw keyError('PIN_CONTENT_KMS_TOKEN_FILE cannot be read or is empty');
    const url = new URL(`v1/${this.mount}/${operation}/${this.key}`, this.base);
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-vault-token': token },
      body: JSON.stringify(body),
      // Invariant 12: the allowlisted host is the only destination; a redirect elsewhere is refused.
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    }).catch(() => {
      throw keyError('The content KMS cannot be reached');
    });
    if (!response.ok) throw keyError(`The content KMS refused ${operation} (HTTP ${response.status})`);
    const json = (await response.json().catch(() => undefined)) as { data?: Record<string, unknown> } | undefined;
    return json?.data;
  }
}

/**
 * Reads the Transit settings. Invariant 12: the KMS host must be listed in PIN_CONTENT_KMS_ALLOWED_HOSTS (exact,
 * comma-separated hostnames); https is required except for a loopback host. Nothing is contacted here.
 */
export async function loadTransitProvider(env: NodeJS.ProcessEnv) {
  const base = kmsUrl(env.PIN_CONTENT_KMS_URL);
  const allowed = (env.PIN_CONTENT_KMS_ALLOWED_HOSTS ?? '')
    .split(',')
    .map(host => host.trim().toLowerCase())
    .filter(Boolean);
  if (!allowed.includes(base.hostname.toLowerCase()))
    throw keyError('The content KMS host is not listed in PIN_CONTENT_KMS_ALLOWED_HOSTS');
  const mount = env.PIN_CONTENT_KMS_MOUNT ?? 'transit';
  const key = env.PIN_CONTENT_KMS_KEY ?? '';
  if (!mount.split('/').every(part => NAME.test(part))) throw keyError('PIN_CONTENT_KMS_MOUNT is not a valid mount');
  if (!NAME.test(key)) throw keyError('PIN_CONTENT_KMS_KEY must name the Transit key');
  if (!env.PIN_CONTENT_KMS_TOKEN_FILE)
    throw keyError('PIN_CONTENT_KMS_TOKEN_FILE is required for the transit provider');
  return new TransitKeyProvider(base, mount, key, env.PIN_CONTENT_KMS_TOKEN_FILE);
}

function kmsUrl(raw: string | undefined) {
  let url: URL;
  try {
    url = new URL(raw ?? '');
  } catch {
    throw keyError('PIN_CONTENT_KMS_URL must be the KMS base URL, for example https://vault.example.com:8200');
  }
  if (url.username || url.password || url.search || url.hash)
    throw keyError('PIN_CONTENT_KMS_URL must not contain credentials, a query or a fragment');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname)))
    throw keyError('PIN_CONTENT_KMS_URL must use https (plain http only on loopback)');
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url;
}

const base64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');
