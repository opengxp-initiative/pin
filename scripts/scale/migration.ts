import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import type pg from 'pg';
import { Migrations } from '../../apps/server/src/migrations.ts';

const history = `SELECT data FROM records WHERE kind='run' AND workspace='demo' AND tenant='demo-org'
  AND data->>'conversationId'='chat-23' ORDER BY data->>'createdAt',id`;

export function latency(values: number[]) {
  const sorted = values.slice().sort((a, b) => a - b);
  const at = (p: number) => Number(sorted[Math.ceil(sorted.length * p) - 1].toFixed(2));
  return { samples: values.length, medianMs: at(0.5), p95Ms: at(0.95), maxMs: at(1) };
}

async function timed<T>(values: number[], work: () => Promise<T>) {
  const start = performance.now();
  const result = await work();
  values.push(performance.now() - start);
  return result;
}

export async function rehearseMigration(pool: pg.Pool) {
  const before: number[] = [];
  for (let i = 0; i < 3; i++) assert.equal((await timed(before, () => pool.query(history))).rowCount, 10);
  const migrations = new Migrations(pool);
  const writes: number[] = [];
  const reads: number[] = [];
  let blocked = 0;
  let done = false;
  async function probe(sql: string, times: number[]) {
    do {
      const row = await timed(times, () => pool.query(sql));
      assert.equal(row.rowCount, 1);
      await delay(20);
    } while (!done);
  }
  async function observe() {
    do {
      const waiting = await pool.query(`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted
        AND relation='records'::regclass AND database=(SELECT oid FROM pg_database WHERE datname=current_database())`);
      blocked = Math.max(blocked, waiting.rows[0].n);
      await delay(20);
    } while (!done);
  }
  async function apply() {
    try {
      await delay(100);
      const start = performance.now();
      const names = await migrations.apply();
      assert.ok(names.includes('0023_conversation_runs'));
      return Math.round(performance.now() - start);
    } finally {
      done = true;
    }
  }
  const [migrationMs] = await Promise.all([
    apply(),
    observe(),
    probe("UPDATE records SET data=data WHERE workspace='demo' AND id='scale-writer'", writes),
    probe("SELECT id FROM records WHERE workspace='demo' AND id='turn-23-1'", reads),
  ]);
  await migrations.verify();
  assert.deepEqual(await migrations.apply(), []);
  const metadata = (
    await pool.query(`SELECT indisvalid,pg_relation_size(indexrelid) AS bytes
    FROM pg_index WHERE indexrelid='records_conversation_runs'::regclass`)
  ).rows[0];
  assert.ok(metadata.indisvalid);
  const after: number[] = [];
  for (let i = 0; i < 30; i++) assert.equal((await timed(after, () => pool.query(history))).rowCount, 10);
  const plan = JSON.stringify((await pool.query('EXPLAIN (FORMAT JSON) ' + history)).rows);
  assert.match(plan, /records_conversation_runs/);
  return {
    migrationMs,
    indexBytes: Number(metadata.bytes),
    maxWaiting: blocked,
    writes: latency(writes),
    reads: latency(reads),
    historyBefore: latency(before),
    historyAfter: latency(after),
  };
}
