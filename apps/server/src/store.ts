import pg from 'pg';
import { randomUUID } from 'node:crypto';
import type { ContentCrypto } from '@pin/content-crypto';
import {
  isSealableEvent,
  openEventData,
  openRecord,
  sealEventData,
  sealRecord,
  sealedConversations,
  sealedInEvents,
  withoutForgedSeals,
} from '@pin/content-crypto/sealing';
import { validationMode } from './config.ts';
import { validateEvent, validateRecord, type ValidationMode } from './record-validation.ts';
import { sha256 } from './trail-chain.ts';
import type { EngineEvent, EventType } from '@pin/core/events';
import { rootLogger } from './logging.ts';
export const id = () => randomUUID();
/** SHA-256 hex digest; the same function the Trail chain uses. */
export const digest = sha256;
export type RecordData = Record<string, any>;
export type Db = pg.Pool | pg.PoolClient;
/** Every tenant-owned read and write names its workspace and tenant. IDs alone never select a record. */
export type Scope = { workspace: string; tenant: string };
/** An authenticated caller. It is its own scope: pass it wherever a workspace scope is required. */
export type Actor = RecordData & Scope;
export const scopeOf = (holder: RecordData): Scope => ({ workspace: holder.workspace, tenant: holder.tenant });
/** The workspace the private demo and its fixtures are bootstrapped into. Other workspaces are created through the API. */
export const demoScope: Scope = { workspace: 'demo', tenant: 'demo-org' };
const RUN_INFO_CAP = 2000;

export class Store {
  pool: pg.Pool;
  /** Per-conversation content encryption. Set once at startup; ordinary chat content cannot be stored without it. */
  content?: ContentCrypto;
  /** The content keys, for erasure. Every server has them; a bare maintenance script may not. */
  get contentKeys(): ContentCrypto {
    requireValue(this.content, 'Content encryption is not configured', 500);
    return this.content;
  }
  private scopes = new Map<string, Scope>();
  private runInfo = new Map<string, { cid: string; tenant: string } | null>();
  /** Whether a record that does not match its kind's schema is refused (`strict`) or logged (`warn`). */
  validation: ValidationMode;
  /** `poolMax` caps connections per pool (the test harness keeps it low); `validation` defaults to the configured mode (`config.ts`). */
  constructor(
    readonly url: string,
    options: { poolMax?: number; validation?: ValidationMode } = {},
  ) {
    this.validation = options.validation ?? validationMode(process.env);
    this.pool = new pg.Pool({ connectionString: url, max: options.poolMax ?? 8 });
    // An idle client lost to a server restart or failover must not crash the process; the next query reconnects.
    this.pool.on('error', err => rootLogger()?.warn({ err }, 'idle database connection lost'));
  }
  /**
   * Writes one record. A record can only be updated inside its own workspace and tenant. Ids share one namespace per
   * workspace: when another kind (or tenant) holds the id nothing is written, and the caller must not go on as if it was.
   */
  async put(kind: string, data: RecordData, scope: Scope, client: Db = this.pool) {
    validateRecord(kind, data, this.validation);
    const stored = await sealRecord(this.content, kind, data, scope, client);
    const written = await client.query(
      `INSERT INTO records(id,kind,workspace,tenant,data) VALUES($1,$2,$3,$4,$5)
       ON CONFLICT(workspace,id) DO UPDATE SET data=$5 WHERE records.kind=$2 AND records.tenant=$4`,
      [data.id, kind, scope.workspace, scope.tenant, stored],
    );
    requireValue(written.rowCount, 'This id is already used by another record in the workspace', 409);
    return data;
  }
  async get(kind: string, key: string, scope: Scope, client: Db = this.pool): Promise<RecordData | undefined> {
    const rows = (
      await client.query('SELECT data FROM records WHERE id=$1 AND kind=$2 AND workspace=$3 AND tenant=$4', [
        key,
        kind,
        scope.workspace,
        scope.tenant,
      ])
    ).rows;
    return rows[0] && openRecord(this.content, kind, rows[0].data, scope.workspace, client);
  }
  /** Lists a kind. Pass `open=false` to filter on plaintext fields first, then decrypt only what is kept with openMany. */
  async list(kind: string, scope: Scope, client: Db = this.pool, open = true): Promise<RecordData[]> {
    const rows = (
      await client.query('SELECT data FROM records WHERE kind=$1 AND workspace=$2 AND tenant=$3 ORDER BY id', [
        kind,
        scope.workspace,
        scope.tenant,
      ])
    ).rows;
    const records = rows.map(r => r.data);
    return open ? this.openMany(kind, records, scope.workspace) : records;
  }
  /** Decrypts records read with `list(..., false)`. Keys load in one query; erased content is marked, not thrown. */
  async openMany(kind: string, records: RecordData[], workspace: string): Promise<RecordData[]> {
    await this.content?.preload(workspace, sealedConversations(kind, records));
    return Promise.all(records.map(record => openRecord(this.content, kind, record, workspace, this.pool)));
  }
  /**
   * BACKGROUND WORKERS ONLY (restart recovery, sweeps, webhook delivery). Never call this from a request path:
   * it ignores the caller's workspace. Workers must write back with the record's own workspace.
   */
  async listAcrossWorkspaces(kind: string, client: Db = this.pool): Promise<RecordData[]> {
    const rows = (await client.query('SELECT workspace,data FROM records WHERE kind=$1 ORDER BY workspace,id', [kind]))
      .rows;
    return Promise.all(rows.map(r => openRecord(this.content, kind, r.data, r.workspace, client)));
  }
  /**
   * Finds a record whose id is itself a bearer secret or globally unique (credential digest, username, webhook id)
   * and reports the scope it lives in. Only authentication and signature checks may use this.
   */
  async locate(
    kind: string,
    key: string,
    client: Db = this.pool,
  ): Promise<{ scope: Scope; data: RecordData } | undefined> {
    const row = (
      await client.query('SELECT workspace,tenant,data FROM records WHERE id=$1 AND kind=$2 LIMIT 1', [key, kind])
    ).rows[0];
    return row && { scope: { workspace: row.workspace, tenant: row.tenant }, data: row.data };
  }
  /** The tenant of a workspace comes from the workspace's own record, never from a caller. */
  async scopeFor(workspace: string): Promise<Scope | undefined> {
    const known = this.scopes.get(workspace);
    if (known) return known;
    const row = (
      await this.pool.query(`SELECT tenant FROM records WHERE kind='workspace' AND workspace=$1 AND id=$1`, [workspace])
    ).rows[0];
    if (!row) return undefined;
    const scope = { workspace, tenant: row.tenant as string };
    this.scopes.set(workspace, scope);
    return scope;
  }
  async requireScope(workspace: string): Promise<Scope> {
    const scope = await this.scopeFor(workspace);
    requireValue(scope, 'Workspace not found', 403);
    return scope;
  }
  async event(
    actor: RecordData,
    type: EventType | EngineEvent,
    written: unknown,
    runId?: string,
    client: Db = this.pool,
  ) {
    const plain = withoutForgedSeals(written);
    validateEvent(type, plain, this.validation);
    const data = await this.sealEvent(actor, type, plain, runId, client);
    const payload = JSON.stringify({
      workspace: actor.workspace,
      runId: runId ?? null,
      actorId: actor.id,
      type,
      data,
      provenance: {
        credentialKind: actor.credentialKind ?? 'service',
        deviceId: actor.deviceId ?? null,
        clientId: actor.clientId ?? null,
      },
      recordedAt: new Date().toISOString(),
    });
    const result = await client.query('SELECT * FROM pin_append_event($1,$2,$3,$4,$5)', [
      actor.workspace,
      runId ?? null,
      actor.id,
      type,
      payload,
    ]);
    return {
      seq: Number(result.rows[0].seq),
      runId,
      actorId: actor.id,
      type,
      data: plain,
      createdAt: result.rows[0].created_at.toISOString(),
      prevHash: result.rows[0].prev_hash,
      hash: result.rows[0].hash,
      payload,
    };
  }

  /** Chat text in an ordinary run's event is stored as ciphertext; the hash chain then covers the ciphertext. */
  private async sealEvent(actor: RecordData, type: string, data: unknown, runId: string | undefined, client: Db) {
    if (!runId || !isSealableEvent(type)) return data;
    const run = await this.runConversation(actor.workspace, runId, client);
    if (!run) return data;
    return sealEventData(this.content, type, data, { workspace: actor.workspace, tenant: run.tenant }, run.cid, client);
  }

  private async runConversation(workspace: string, runId: string, client: Db) {
    const key = workspace + '\n' + runId;
    const known = this.runInfo.get(key);
    if (known !== undefined) return known;
    const row = (
      await client.query(
        `SELECT tenant,data->>'conversationId' AS cid,data->>'profile' AS profile FROM records WHERE kind='run' AND workspace=$1 AND id=$2`,
        [workspace, runId],
      )
    ).rows[0];
    const info =
      row?.profile === 'ordinary' && row.cid ? { cid: row.cid as string, tenant: row.tenant as string } : null;
    if (row) {
      if (this.runInfo.size >= RUN_INFO_CAP) this.runInfo.delete(this.runInfo.keys().next().value!);
      this.runInfo.set(key, info);
    }
    return info;
  }
  async events(workspace: string, runId?: string, after = 0, client: Db = this.pool, limit?: number) {
    const r = await client.query(
      'SELECT * FROM events WHERE workspace=$1 AND ($2::text IS NULL OR run_id=$2) AND seq>$3 ORDER BY seq LIMIT $4',
      [workspace, runId ?? null, after, limit ?? null],
    );
    await this.content?.preload(workspace, sealedInEvents(r.rows));
    return Promise.all(
      r.rows.map(async e => {
        const opened = await openEventData(this.content, e.data, workspace, client);
        return {
          seq: Number(e.seq),
          runId: e.run_id,
          actorId: e.actor_id,
          type: e.type,
          data: opened.data,
          ...(opened.erased && { erased: true as const }),
          createdAt: e.created_at.toISOString(),
          prevHash: e.prev_hash,
          hash: e.hash,
          // The stored payload is what the chain hashes: ciphertext for sealed fields, never decrypted.
          payload: e.payload_text,
        };
      }),
    );
  }
  async transaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      return await this.transactionOn(c, work);
    } finally {
      c.release();
    }
  }
  /** A transaction on a connection the caller holds, e.g. one that keeps a session lock past the commit. */
  async transactionOn<T>(c: pg.PoolClient, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    try {
      await c.query('BEGIN');
      const value = await work(c);
      await c.query('COMMIT');
      return value;
    } catch (e) {
      await c.query('ROLLBACK');
      throw e;
    } finally {
      this.content?.finishTransaction(c);
    }
  }
  /**
   * Holds one workspace's Trail append lock until the transaction ends, so a read of the head is settled.
   * Must match the lock in pin_append_event (migration 0014).
   */
  async lockChain(workspace: string, client: Db) {
    await client.query('SELECT pg_advisory_xact_lock(710002, hashtext($1))', [workspace]);
  }
  // Advisory lock keys. One-key: 710001 store.exclusive (ledger writes), 710003 migrations, 710004 retention sweep,
  // 710005 notifier, 710006 trail anchoring, 710007 overdue audit-review alert. Two-key: (710002, hashtext(workspace)) per-workspace Trail append,
  // (710008, hashtext(workspace)) per-workspace anchoring session lock (TrailAnchors.commitAndSign, anchorWorkspace).
  // The old one-key 710002 (a global append lock) is retired. Each worker needs its own key.
  async exclusive<T>(work: (client: pg.PoolClient) => Promise<T>) {
    return this.transaction(async c => {
      await c.query('SELECT pg_advisory_xact_lock(710001)');
      return work(c);
    });
  }
}
export function requireValue(value: unknown, message: string, code = 400): asserts value {
  if (!value) throw Object.assign(new Error(message), { statusCode: code });
}
