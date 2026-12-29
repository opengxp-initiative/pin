import pg from 'pg';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { KeyRing } from './key-ring.ts';

type Db = pg.Pool | pg.PoolClient;
type Scope = { workspace: string; tenant: string };

/** Ciphertext stored in place of a plaintext field. `digest` is the SHA-256 of `ct`; the Trail chain covers both. */
export type Sealed = { $sealed: 'v1'; cid: string; ct: string; digest: string };
export type Opened = { erased: false; value: unknown } | { erased: true };
/** Who a Trail event is recorded for: a person, or the `service` actor of a background job. */
type Actor = Record<string, any>;
export type Erasure = { erased: boolean; reason: 'destroyed' | 'already-destroyed' | 'no-key' };

/** Where key destruction and rotation record their Trail events. The server's Store satisfies it. */
export interface TrailWriter {
  lockChain(workspace: string, client: Db): Promise<void>;
  event(actor: Actor, type: string, data: unknown, runId?: string, client?: Db): Promise<unknown>;
  transaction<T>(work: (tx: pg.PoolClient) => Promise<T>): Promise<T>;
}
type Entry = { dek: Buffer | undefined; expires: number };
type CacheRead = { generation: number; expires: number };
type KeyRow = { wrapped_dek: Buffer; kek_id: string; destroyed_at: unknown };

const IV_BYTES = 12;
const TAG_BYTES = 16;
const DEFAULT_TTL_MS = 60_000;
const DEFAULT_MAX_KEYS = 1024;

export const isSealed = (value: unknown): value is Sealed =>
  !!value &&
  typeof value === 'object' &&
  (value as Sealed).$sealed === 'v1' &&
  typeof (value as Sealed).ct === 'string';

/**
 * Per-conversation AES-256-GCM content keys. Each key is stored wrapped by the key ring's active KEK in `content_keys`,
 * with the id of that KEK; keys still under an older KEK unwrap with it until rotation moves them.
 * Unwrapped keys live in a small TTL cache and are zeroed on eviction. Another server instance can keep a destroyed
 * key for up to one TTL; that window is the documented limit of in-memory caching.
 */
export class ContentCrypto {
  private cache = new Map<string, Entry>();
  private generation = 0;
  private pendingEvictions = new WeakMap<Db, Set<string>>();

  private trail?: TrailWriter;
  private ttlMs: number;
  private maxKeys: number;

  /** `trail` is required only to destroy keys; a reader (migration, tests) can leave it out. */
  constructor(
    private pool: pg.Pool,
    private ring: KeyRing,
    options: { trail?: TrailWriter; ttlMs?: number; maxKeys?: number } = {},
  ) {
    this.trail = options.trail;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.maxKeys = options.maxKeys ?? DEFAULT_MAX_KEYS;
  }

  /** Non-secret fingerprint of the active KEK, for installation qualification and escrow matching. */
  get kekId() {
    return this.ring.activeId;
  }

  /**
   * Startup check: fails clearly when a live key is wrapped by a KEK this server does not hold, or when a held KEK
   * cannot open a key of this database. One key per KEK is opened.
   */
  async verify() {
    const rows = (
      await this.pool.query(
        `SELECT DISTINCT ON (kek_id) workspace,conversation_id,wrapped_dek,kek_id FROM content_keys
         WHERE destroyed_at IS NULL ORDER BY kek_id,created_at`,
      )
    ).rows;
    for (const row of rows)
      (await this.ring.unwrap(row.wrapped_dek, row.kek_id, keyContext(row.workspace, row.conversation_id))).fill(0);
  }

  async seal(value: unknown, scope: Scope, cid: string, client: Db = this.pool): Promise<Sealed> {
    const key = await this.keyFor(scope.workspace, cid, client, scope.tenant);
    if (!key) throw Object.assign(new Error('Conversation content has been erased'), { statusCode: 409 });
    try {
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from(contentContext(scope.workspace, cid)));
      const body = Buffer.concat([cipher.update(JSON.stringify(value) ?? 'null', 'utf8'), cipher.final()]);
      const ct = Buffer.concat([iv, body, cipher.getAuthTag()]).toString('base64');
      return { $sealed: 'v1', cid, ct, digest: createHash('sha256').update(ct).digest('hex') };
    } finally {
      key.fill(0);
    }
  }

  async open(sealed: Sealed, workspace: string, client: Db = this.pool): Promise<Opened> {
    const key = await this.keyFor(workspace, sealed.cid, client);
    if (!key) return { erased: true };
    try {
      const raw = Buffer.from(sealed.ct, 'base64');
      const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, IV_BYTES));
      decipher.setAAD(Buffer.from(contentContext(workspace, sealed.cid)));
      decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
      const text = Buffer.concat([decipher.update(raw.subarray(IV_BYTES, raw.length - TAG_BYTES)), decipher.final()]);
      return { erased: false, value: JSON.parse(text.toString('utf8')) };
    } catch {
      throw Object.assign(new Error('Stored content failed its integrity check'), { statusCode: 500 });
    } finally {
      key.fill(0);
    }
  }

  /** Loads many conversations' keys in one query so a list read does not cost one query per row. */
  async preload(workspace: string, cids: string[]) {
    const missing = [...new Set(cids)].filter(cid => !this.live(workspace, cid));
    if (!missing.length) return;
    const read = this.cacheRead();
    const rows = (
      await this.pool.query(
        `SELECT conversation_id,wrapped_dek,kek_id,destroyed_at FROM content_keys WHERE workspace=$1 AND conversation_id=ANY($2)`,
        [workspace, missing],
      )
    ).rows;
    for (const row of rows) (await this.unwrap(workspace, row.conversation_id, row, read))?.fill(0);
  }

  /**
   * Crypto-shreds one conversation: overwrites its wrapped data key, marks it destroyed and writes the
   * `content.erased` Trail event, in one transaction. The sealed ciphertext stays where it is (the Trail chain still
   * verifies over it), but nothing can decrypt it again. Inside a caller's transaction (`client`) the key is destroyed
   * with that transaction's commit or rollback. Returns `no-key` for a conversation that never held sealed content.
   */
  async destroy(
    scope: Scope,
    cid: string,
    reason: string,
    options: { actor?: Actor; client?: Db } = {},
  ): Promise<Erasure> {
    const trail = this.trail;
    if (!trail) throw new Error('This content key store cannot destroy keys: it has no Trail');
    const actor = options.actor ?? { id: 'service', workspace: scope.workspace };
    const work = async (tx: Db): Promise<Erasure> => {
      // Policy changes and retention already hold the append lock. Take locks in the same order everywhere.
      await trail.lockChain(scope.workspace, tx);
      // Overwrite, never delete: the zero bytes replace the wrapped key in this row.
      const updated = await tx.query(
        `UPDATE content_keys SET wrapped_dek=decode(repeat('00',octet_length(wrapped_dek)),'hex'),destroyed_at=now(),destroy_reason=$4
         WHERE workspace=$1 AND tenant=$2 AND conversation_id=$3 AND destroyed_at IS NULL RETURNING kek_id`,
        [scope.workspace, scope.tenant, cid, reason],
      );
      if (!updated.rowCount) {
        const exists = await tx.query(
          'SELECT 1 FROM content_keys WHERE workspace=$1 AND tenant=$2 AND conversation_id=$3',
          [scope.workspace, scope.tenant, cid],
        );
        return { erased: false, reason: exists.rowCount ? 'already-destroyed' : 'no-key' };
      }
      await trail.event(
        actor,
        'content.erased',
        { conversationId: cid, reason, kekId: updated.rows[0].kek_id },
        undefined,
        tx,
      );
      return { erased: true, reason: 'destroyed' };
    };
    const result = options.client ? await work(options.client) : await trail.transaction(work);
    const key = cacheKey(scope.workspace, cid);
    this.generation++;
    this.evict(key);
    if (options.client) {
      const keys = this.pendingEvictions.get(options.client) ?? new Set<string>();
      keys.add(key);
      this.pendingEvictions.set(options.client, keys);
    }
    return result;
  }

  /** Other pool connections can still see the old row until the erasing transaction finishes. */
  finishTransaction(client: Db) {
    const keys = this.pendingEvictions.get(client);
    if (!keys) return;
    this.pendingEvictions.delete(client);
    this.generation++;
    for (const key of keys) this.evict(key);
  }

  /** Conversations of `workspace` whose keys are not destroyed, among `cids`. */
  async liveKeys(workspace: string, cids: string[], client: Db = this.pool): Promise<Set<string>> {
    const rows = (
      await client.query(
        `SELECT conversation_id FROM content_keys WHERE workspace=$1 AND conversation_id=ANY($2) AND destroyed_at IS NULL`,
        [workspace, cids],
      )
    ).rows;
    return new Set(rows.map(row => row.conversation_id as string));
  }

  close() {
    this.generation++;
    for (const key of [...this.cache.keys()]) this.evict(key);
  }

  /** Each operation owns its buffer. Cache eviction may zero the cached copy at any await. */
  private async keyFor(workspace: string, cid: string, client: Db, tenant?: string): Promise<Buffer | undefined> {
    const hit = this.live(workspace, cid);
    if (hit) return hit.dek && Buffer.from(hit.dek);
    const read = client === this.pool ? this.cacheRead() : undefined;
    const row = (
      await client.query(
        `SELECT wrapped_dek,kek_id,destroyed_at FROM content_keys WHERE workspace=$1 AND conversation_id=$2`,
        [workspace, cid],
      )
    ).rows[0];
    if (!row) return tenant ? this.create({ workspace, tenant }, cid, client) : undefined;
    return this.unwrap(workspace, cid, row, read);
  }

  private async create(scope: Scope, cid: string, client: Db): Promise<Buffer | undefined> {
    const dek = randomBytes(32);
    try {
      const wrapped = await this.ring.wrap(dek, keyContext(scope.workspace, cid));
      const read = this.cacheRead();
      const inserted = await client.query(
        `INSERT INTO content_keys(workspace,tenant,conversation_id,wrapped_dek,kek_id) VALUES($1,$2,$3,$4,$5)
         ON CONFLICT DO NOTHING`,
        [scope.workspace, scope.tenant, cid, wrapped, this.ring.activeId],
      );
      if (inserted.rowCount) {
        // A key created in a transaction may still roll back.
        if (client === this.pool) this.store(cacheKey(scope.workspace, cid), dek, read);
        return dek;
      }
    } catch (error) {
      dek.fill(0);
      throw error;
    }
    dek.fill(0);
    return this.keyFor(scope.workspace, cid, client);
  }

  private async unwrap(workspace: string, cid: string, row: KeyRow, read?: CacheRead) {
    if (row.destroyed_at) {
      if (read) this.store(cacheKey(workspace, cid), undefined, read);
      return undefined;
    }
    const dek = await this.ring.unwrap(row.wrapped_dek, row.kek_id, keyContext(workspace, cid));
    if (read) this.store(cacheKey(workspace, cid), dek, read);
    return dek;
  }

  private live(workspace: string, cid: string) {
    const key = cacheKey(workspace, cid);
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    if (entry.expires > Date.now()) return entry;
    this.evict(key);
    return undefined;
  }

  // Measure the lifetime from before the database read, even when a KMS is slow.
  private cacheRead(): CacheRead {
    return { generation: this.generation, expires: Date.now() + this.ttlMs };
  }

  private store(key: string, dek: Buffer | undefined, read: CacheRead) {
    if (this.maxKeys <= 0 || read.generation !== this.generation || read.expires <= Date.now()) return;
    this.evict(key);
    while (this.cache.size >= this.maxKeys) this.evict(this.cache.keys().next().value!);
    this.cache.set(key, { dek: dek && Buffer.from(dek), expires: read.expires });
  }

  private evict(key: string) {
    this.cache.get(key)?.dek?.fill(0);
    this.cache.delete(key);
  }
}

const cacheKey = (workspace: string, cid: string) => workspace + '\n' + cid;
export const keyContext = (workspace: string, cid: string) => `pin-dek:v1:${workspace}:${cid}`;
const contentContext = (workspace: string, cid: string) => `pin-content:v1:${workspace}:${cid}`;
