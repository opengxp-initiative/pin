import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import type pg from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import { logWorkerError } from './logging.ts';
import type { Db, Scope, Store } from './store.ts';

/** Sweeps for dead holders' work every this many ticks. */
const SWEEP_TICKS = 5;

/**
 * SQL condition: the holder named by `column` has no live lease (crashed, stalled past its lease, or unknown).
 * Work without any holder predates instance leases; only startup recovery (`unheld`) takes it, never a sweep.
 */
export const holderGone = (column: string, unheld = true) =>
  `${unheld ? '' : `${column} IS NOT NULL AND `}NOT EXISTS (SELECT 1 FROM instances i WHERE i.id = ${column} AND i.lease_until > now())`;

type Stranded = Scope & { id: string };

/**
 * Lists in-flight records of `kind` whose holder has no live lease; with `unheld`, also those without `heldBy`
 * (written before instance leases). `where` must repeat a partial index predicate of migration 0017.
 */
export async function strandedRecords(store: Store, kind: string, where: string, unheld: boolean): Promise<Stranded[]> {
  const gone = holderGone(`records.data->>'heldBy'`, unheld);
  const sql = `SELECT workspace,tenant,id FROM records WHERE kind=$1 AND ${where} AND ${gone} ORDER BY workspace,id`;
  return (await store.pool.query(sql, [kind])).rows;
}

/**
 * Re-reads a stranded record under a row lock inside `tx`. Returns undefined when it finished meanwhile, so a late
 * result its holder wrote first is never overwritten. An expired lease never comes back, so the holder stays gone.
 */
export async function lockStranded(store: Store, tx: pg.PoolClient, kind: string, row: Stranded, inFlight: string[]) {
  await tx.query(`SELECT 1 FROM records WHERE kind=$1 AND workspace=$2 AND id=$3 FOR UPDATE`, [
    kind,
    row.workspace,
    row.id,
  ]);
  const record = await store.get(kind, row.id, row, tx);
  const state = kind === 'schedule-firing' ? record?.outcome : record?.status;
  return record && inFlight.includes(state) ? record : undefined;
}

export type HeartbeatWork = {
  /** Every tick, after the lease was renewed (cancellation polling). */
  tick: () => Promise<void>;
  /** Every few ticks: recover the work of holders whose lease ran out (never unheld work, see `holderGone`). */
  sweep: () => Promise<void>;
  /** The lease had already run out: other replicas may have recovered this instance's work. */
  lost: () => void;
};

/**
 * The lease of this app instance (one process, or one `createServer()` in tests). Its id is opaque and stable for
 * the instance's lifetime; in-flight work records it as `heldBy`. The lease lives in the `instances` table on the
 * database clock. A lease that ran out is final: renewal fails, the instance aborts what it holds and continues
 * under a new id, because another replica may already have marked its work interrupted or uncertain.
 */
export class InstanceLease {
  id = randomUUID();
  private timer?: NodeJS.Timeout;
  private active?: Promise<void>;
  private ticks = 0;

  constructor(
    private pool: pg.Pool,
    readonly leaseMs = 30000,
    private tickMs = 2000,
  ) {}

  async register() {
    await this.pool.query(
      `INSERT INTO instances(id,host,pid,lease_until) VALUES($1,$2,$3,now() + make_interval(secs => $4))`,
      [this.id, hostname(), process.pid, this.leaseMs / 1000],
    );
  }

  /** Extends a live lease. Returns false (and re-registers under a new id) when it had already run out. */
  async renew(): Promise<boolean> {
    const renewed = await this.pool.query(
      `UPDATE instances SET lease_until = now() + make_interval(secs => $2) WHERE id=$1 AND lease_until > now()`,
      [this.id, this.leaseMs / 1000],
    );
    if (renewed.rowCount) return true;
    this.id = randomUUID();
    await this.register();
    return false;
  }

  /** True while `holder` (by default this instance) has a live lease. Pass a transaction to decide inside it. */
  async isLive(client: Db = this.pool, holder = this.id) {
    const row = await client.query(`SELECT 1 FROM instances WHERE id=$1 AND lease_until > now()`, [holder]);
    return row.rowCount === 1;
  }

  start(work: HeartbeatWork, log: FastifyBaseLogger) {
    this.timer = setInterval(() => {
      if (this.active) return;
      this.active = this.beat(work)
        .catch(e => logWorkerError(log, 'instance-heartbeat', e))
        .finally(() => {
          this.active = undefined;
        });
    }, this.tickMs);
    this.timer.unref();
  }

  async stop() {
    clearInterval(this.timer);
    await this.active;
  }

  /** Ends the lease on a clean shutdown, so other replicas recover anything left without waiting for expiry. */
  async release() {
    await this.pool.query(`DELETE FROM instances WHERE id=$1`, [this.id]);
  }

  private async beat(work: HeartbeatWork) {
    if (!(await this.renew())) work.lost();
    await work.tick();
    if (++this.ticks % SWEEP_TICKS) return;
    await work.sweep();
    // Rows of dead holders are kept an hour for diagnosis; a missing row already means "gone".
    await this.pool.query(`DELETE FROM instances WHERE lease_until < now() - interval '1 hour'`);
  }
}
