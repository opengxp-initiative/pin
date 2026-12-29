import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { Migrations } from '../../apps/server/src/migrations.ts';
import { RetentionSweep } from '../../apps/server/src/retention-sweep.ts';
import type { Context } from '../../apps/server/src/context.ts';

// Only the synthetic harness can create this layout. Never repair an index that predates the drill.
export async function interruptBuild(pool: pg.Pool) {
  const index = 'records_conversation_runs';
  const state = await pool.query(
    `SELECT current_database() AS database, to_regclass($1) AS existing,
    (SELECT max(version) FROM schema_version) AS latest`,
    [index],
  );
  assert.match(state.rows[0].database, /^pin_test_[a-f0-9]{12}$/);
  assert.equal(state.rows[0].existing, null);
  assert.equal(state.rows[0].latest, 22);
  assert.ok(pool.options.connectionString);
  assert.equal(new URL(pool.options.connectionString).pathname, '/' + state.rows[0].database);
  const reader = await pool.connect();
  const builder = new pg.Pool({ connectionString: pool.options.connectionString, max: 1, lock_timeout: 2500 });
  const began = performance.now();
  let wrote = false;
  try {
    await reader.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const { pid } = (await reader.query('SELECT pg_backend_pid() AS pid')).rows[0];
    const snapshot = "SELECT data FROM records WHERE workspace='demo' AND id='scale-writer'";
    assert.deepEqual((await reader.query(snapshot)).rows, [{ data: {} }]);
    // Keep an old snapshot through the final validation wait. Only the builder has a lock timeout.
    let stopped = false;
    const failure = assert
      .rejects(new Migrations(builder).apply(), /0023_conversation_runs.*lock timeout/)
      .finally(() => {
        stopped = true;
      });
    try {
      while (!stopped) {
        const waiting = await pool.query(
          `SELECT 1 FROM pg_stat_progress_create_index
          WHERE datname=current_database() AND relid='records'::regclass
            AND phase='waiting for old snapshots' AND current_locker_pid=$1`,
          [pid],
        );
        if (waiting.rowCount) {
          const result = await pool.query(
            `UPDATE records SET data='{"changed":true}' WHERE workspace='demo' AND id='scale-writer'`,
          );
          assert.equal(result.rowCount, 1);
          wrote = true;
          assert.deepEqual((await reader.query(snapshot)).rows, [{ data: {} }]);
          break;
        }
        await delay(50);
      }
    } finally {
      await failure;
    }
  } finally {
    await reader.query('ROLLBACK');
    reader.release();
    await builder.end();
  }
  assert.ok(wrote, 'did not observe the snapshot wait');
  const invalid = await pool.query(`SELECT indisvalid, indisready FROM pg_index
    WHERE indexrelid='records_conversation_runs'::regclass AND indrelid='records'::regclass`);
  assert.deepEqual(invalid.rows, [{ indisvalid: false, indisready: true }]);
  await assert.rejects(new Migrations(pool).apply(), /Invalid or conflicting records_conversation_runs/);
  assert.equal((await pool.query('SELECT 1 FROM schema_version WHERE version>=23')).rowCount, 0);
  await pool.query('DROP INDEX CONCURRENTLY records_conversation_runs');
  return { interruptedMs: Math.round(performance.now() - began), wrote, rejectedInvalid: true };
}

// The normal exercise already expired 20 threads. Age another 102 and add one thread spanning three cursor pages.
// Its newest turn must protect all the earlier ones, even when they are individually past the policy deadline.
export async function drainBacklog(c: Context) {
  const pool = c.store.pool;
  const aged = await pool.query(`UPDATE records SET data=jsonb_set(data,'{createdAt}',
      to_jsonb(to_char((data->>'createdAt')::timestamptz AT TIME ZONE 'UTC' - interval '100 days','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
    WHERE workspace='demo' AND id IN (
      SELECT 'chat-'||n FROM generate_series(101,202) n UNION ALL
      SELECT 'turn-'||n||'-'||i FROM generate_series(101,202) n CROSS JOIN generate_series(1,10) i)`);
  assert.equal(aged.rowCount, 1122);
  const newest = new Date();
  const old = new Date(newest.getTime() - 110 * 86400000);
  await pool.query(
    `INSERT INTO records (id,kind,workspace,data)
    SELECT 'skew-'||n,CASE WHEN n=0 THEN 'conversation' ELSE 'run' END,'demo',
      jsonb_build_object('id','skew-'||n, 'actorId','person-1','workspace','demo','mode','chat',
        'createdAt',CASE WHEN n=8200 THEN $1::text ELSE $2::text END) ||
      CASE WHEN n=0 THEN '{}'::jsonb ELSE jsonb_build_object('profile','ordinary','preset','general',
        'status','completed','conversationId','skew-0') END FROM generate_series(0,8200) n`,
    [newest.toISOString(), old.toISOString()],
  );
  const batches = [];
  for (const expected of [500, 500, 122, 0]) {
    const start = performance.now();
    const removed = await new RetentionSweep(c).sweepOnce();
    assert.equal(removed, expected);
    batches.push({ removed, elapsedMs: Math.round(performance.now() - start) });
  }
  const tally = await pool.query(`SELECT count(DISTINCT data->>'id')::int AS ids,count(*)::int AS total
    FROM events WHERE workspace='demo' AND type='retention.expired'`);
  assert.deepEqual(tally.rows[0], { ids: 1342, total: 1342 });
  const kept = await pool.query(
    `SELECT count(*)::int AS kept FROM records WHERE workspace='demo'
    AND id LIKE 'skew-%' AND retention_class='chat' AND retain_until=$1`,
    [new Date(newest.getTime() + 90 * 86400000)],
  );
  assert.equal(kept.rows[0].kept, 8201);
  return { batches, ...tally.rows[0], ...kept.rows[0], peakKiB: process.resourceUsage().maxRSS };
}
