import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { type Db, type RecordData, type Scope, type Store } from './store.ts';

type Row = { workspace: string; tenant: string; id: string };

/**
 * Lease-based claiming for outbox-style records (`status`, `nextAttempt`, `attempts`) shared by several replicas.
 * A claim is one transaction that locks the row (`FOR UPDATE SKIP LOCKED`, so a racing replica skips it) and stamps
 * `claimedBy` and `leaseUntil`. Only a lease that has run out is ever recovered, never another replica's live claim.
 */
export class LeaseClaims {
  /** Unique per process: two workers in one process (tests) are still two claimants. */
  readonly replicaId = `${hostname()}-${process.pid}-${randomUUID().slice(0, 8)}`;

  constructor(
    private store: Store,
    private kind: string,
    private now: () => number = Date.now,
  ) {}

  /** Claims the next due pending record, or undefined. One at a time so the lease starts right before the send. */
  async claimNext(
    leaseMs: number,
    onClaim?: (record: RecordData, tx: Db) => Promise<unknown>,
  ): Promise<RecordData | undefined> {
    return this.store.transaction(async tx => {
      const row = await this.lockOne(
        tx,
        `data->>'status'='pending' AND (data->>'nextAttempt')::bigint <= $2`,
        `(data->>'nextAttempt')::bigint`,
      );
      if (!row) return undefined;
      const scope = scopeOf(row);
      const record = (await this.store.get(this.kind, row.id, scope, tx))!;
      Object.assign(record, {
        status: 'dispatching',
        attempts: record.attempts + 1,
        claimedBy: this.replicaId,
        leaseUntil: this.now() + leaseMs,
      });
      await this.store.put(this.kind, record, scope, tx);
      await onClaim?.(record, tx);
      return record;
    });
  }

  /**
   * Resolves every claim whose lease ran out (its replica crashed or stalled). `resolve` picks the outcome: a retry
   * where a repeat is harmless, `uncertain` where it is not. A record another replica holds locked is left to it.
   */
  async recoverExpired(
    resolve: (record: RecordData) => RecordData,
    after?: (record: RecordData, tx: Db) => Promise<unknown>,
  ): Promise<number> {
    return this.store.transaction(async tx => {
      let recovered = 0;
      for (;;) {
        const row = await this.lockOne(
          tx,
          `data->>'status'='dispatching' AND COALESCE((data->>'leaseUntil')::bigint,0) < $2`,
          'id',
        );
        if (!row) return recovered;
        const scope = scopeOf(row);
        const record = resolve((await this.store.get(this.kind, row.id, scope, tx))!);
        await this.store.put(this.kind, record, scope, tx);
        await after?.(record, tx);
        recovered++;
      }
    });
  }

  /**
   * Writes the outcome of an attempt this replica claimed, if it still owns it. A record recovered meanwhile is
   * not overwritten (returns false); `uncertain` is still ours to settle, because the late result is then known.
   */
  async settle(
    held: RecordData,
    scope: Scope,
    patch: RecordData,
    after?: (record: RecordData, tx: Db) => Promise<unknown>,
  ): Promise<boolean> {
    return this.store.transaction(async tx => {
      await tx.query(`SELECT 1 FROM records WHERE kind=$1 AND workspace=$2 AND id=$3 FOR UPDATE`, [
        this.kind,
        scope.workspace,
        held.id,
      ]);
      const fresh = await this.store.get(this.kind, held.id, scope, tx);
      const ours =
        fresh?.claimedBy === this.replicaId &&
        fresh.attempts === held.attempts &&
        ['dispatching', 'uncertain'].includes(fresh.status);
      if (!fresh || !ours) return false;
      const settled = { ...fresh, ...patch };
      delete settled.claimedBy;
      delete settled.leaseUntil;
      await this.store.put(this.kind, settled, scope, tx);
      await after?.(settled, tx);
      return true;
    });
  }

  private async lockOne(tx: Db, where: string, order: string): Promise<Row | undefined> {
    const rows = (
      await tx.query(
        `SELECT workspace,tenant,id FROM records WHERE kind=$1 AND ${where} ORDER BY ${order} LIMIT 1 FOR UPDATE SKIP LOCKED`,
        [this.kind, this.now()],
      )
    ).rows;
    return rows[0];
  }
}

const scopeOf = (row: Row): Scope => ({ workspace: row.workspace, tenant: row.tenant });
