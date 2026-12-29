import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { keyContext, type TrailWriter } from './crypto.ts';
import type { KeyRing } from './key-ring.ts';

type Db = pg.Pool | pg.PoolClient;
/** The database the keys live in, and where rotation records its Trail events. The server's Store satisfies it. */
export type KeyStore = TrailWriter & { pool: pg.Pool };

const LOCK_KEY = 710020;
const DEFAULT_BATCH = 200;

type KeyRow = { conversation_id: string; wrapped_dek: Buffer; kek_id: string };
export type WorkspaceRotation = { workspace: string; rewrapped: number; remaining: number };
export type Retirement = { kekId: string; liveReferences: number; retirable: boolean };

/**
 * Moves every live conversation data key onto the ring's active KEK. Only the wrapped key and its kek_id change; the
 * data key inside is the same, so sealed content is never read or rewritten. Each batch is one transaction, so a crash
 * loses at most the open batch and a rerun continues with what is still under an older KEK. Destroyed keys are never
 * selected, and the database refuses to change them. Trail events carry KEK ids (fingerprints) and counts, never keys.
 */
export class KekRotation {
  constructor(
    private store: KeyStore,
    private ring: KeyRing,
    private batchSize = DEFAULT_BATCH,
  ) {}

  /** Live wrapped keys per KEK id, across all workspaces. Destroyed keys hold no usable material and are not counted. */
  async references(): Promise<Record<string, number>> {
    const rows = (
      await this.store.pool.query(
        'SELECT kek_id,count(*)::int AS n FROM content_keys WHERE destroyed_at IS NULL GROUP BY kek_id ORDER BY kek_id',
      )
    ).rows;
    return Object.fromEntries(rows.map(row => [row.kek_id, row.n]));
  }

  async rotate(): Promise<{ rotationId: string; toKekId: string; workspaces: WorkspaceRotation[] }> {
    const rotationId = randomUUID();
    const workspaces = await this.whileLocked(async () => {
      const done: WorkspaceRotation[] = [];
      for (const workspace of await this.pendingWorkspaces())
        done.push(await this.rotateWorkspace(rotationId, workspace));
      return done;
    });
    return { rotationId, toKekId: this.ring.activeId, workspaces };
  }

  /**
   * Retirement check: a KEK may be removed from the deployment only when no live key references it. When clear, the
   * verification is recorded in every workspace that holds content keys; the operator then removes the KEK file.
   */
  async verifyRetirement(kekId: string): Promise<Retirement> {
    if (kekId === this.ring.activeId) throw new Error('The active KEK cannot be retired; rotate to a new KEK first');
    const liveReferences = (await this.references())[kekId] ?? 0;
    if (liveReferences) return { kekId, liveReferences, retirable: false };
    const rows = (await this.store.pool.query('SELECT DISTINCT workspace FROM content_keys ORDER BY workspace')).rows;
    for (const { workspace } of rows)
      await this.store.event(service(workspace), 'content.kek.retirement-verified', {
        kekId,
        activeKekId: this.ring.activeId,
        liveReferences: 0,
      });
    return { kekId, liveReferences, retirable: true };
  }

  private async rotateWorkspace(rotationId: string, workspace: string): Promise<WorkspaceRotation> {
    const before = await this.pending(workspace);
    await this.store.event(service(workspace), 'content.kek.rotation-started', {
      rotationId,
      toKekId: this.ring.activeId,
      fromKekIds: before.kekIds,
      pending: before.count,
    });
    let rewrapped = 0;
    for (;;) {
      const moved = await this.store.transaction(tx => this.rewrapBatch(tx, workspace));
      if (!moved) break;
      rewrapped += moved;
    }
    const remaining = (await this.pending(workspace)).count;
    await this.store.event(service(workspace), 'content.kek.rotation-finished', {
      rotationId,
      toKekId: this.ring.activeId,
      rewrapped,
      remaining,
    });
    return { workspace, rewrapped, remaining };
  }

  private async rewrapBatch(tx: Db, workspace: string) {
    // FOR UPDATE waits for a concurrent destruction; a key destroyed meanwhile no longer matches and is skipped.
    const rows: KeyRow[] = (
      await tx.query(
        `SELECT conversation_id,wrapped_dek,kek_id FROM content_keys
         WHERE workspace=$1 AND destroyed_at IS NULL AND kek_id<>$2 ORDER BY conversation_id LIMIT $3 FOR UPDATE`,
        [workspace, this.ring.activeId, this.batchSize],
      )
    ).rows;
    for (const row of rows) await this.rewrap(tx, workspace, row);
    return rows.length;
  }

  private async rewrap(tx: Db, workspace: string, row: KeyRow) {
    const context = keyContext(workspace, row.conversation_id);
    const dek = await this.ring.unwrap(row.wrapped_dek, row.kek_id, context);
    try {
      const wrapped = await this.ring.wrap(dek, context);
      // Prove the new wrap opens to the same key before the old one is overwritten.
      const check = await this.ring.unwrap(wrapped, this.ring.activeId, context);
      const same = check.equals(dek);
      check.fill(0);
      if (!same) throw new Error('A rewrapped content key did not open to the same key; rotation stopped');
      const updated = await tx.query(
        `UPDATE content_keys SET wrapped_dek=$3,kek_id=$4
         WHERE workspace=$1 AND conversation_id=$2 AND kek_id=$5 AND destroyed_at IS NULL`,
        [workspace, row.conversation_id, wrapped, this.ring.activeId, row.kek_id],
      );
      if (updated.rowCount !== 1) throw new Error('A content key changed during its rewrap; rotation stopped');
    } finally {
      dek.fill(0);
    }
  }

  private async pendingWorkspaces(): Promise<string[]> {
    const rows = (
      await this.store.pool.query(
        'SELECT DISTINCT workspace FROM content_keys WHERE destroyed_at IS NULL AND kek_id<>$1 ORDER BY workspace',
        [this.ring.activeId],
      )
    ).rows;
    return rows.map(row => row.workspace);
  }

  private async pending(workspace: string) {
    const rows = (
      await this.store.pool.query(
        `SELECT kek_id,count(*)::int AS n FROM content_keys
         WHERE workspace=$1 AND destroyed_at IS NULL AND kek_id<>$2 GROUP BY kek_id ORDER BY kek_id`,
        [workspace, this.ring.activeId],
      )
    ).rows;
    return { kekIds: rows.map(row => row.kek_id as string), count: rows.reduce((sum, row) => sum + row.n, 0) };
  }

  /** One rotation at a time: a second job refuses instead of interleaving its Trail events. */
  private async whileLocked<T>(work: () => Promise<T>): Promise<T> {
    const client: pg.PoolClient = await this.store.pool.connect();
    try {
      const locked = (await client.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK_KEY])).rows[0].ok;
      if (!locked) throw new Error('Another KEK rotation is running');
      try {
        return await work();
      } finally {
        await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]);
      }
    } finally {
      client.release();
    }
  }
}

const service = (workspace: string) => ({ id: 'service', workspace, credentialKind: 'service' });
