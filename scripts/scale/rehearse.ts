import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { TestService } from '../../tests/harness.ts';
import { untilTerminal } from '../../tests/workspace-support.ts';
import { demoScope } from '../../apps/server/src/store.ts';
import { RetentionSweep } from '../../apps/server/src/retention-sweep.ts';
import { encryptLegacyContent } from '../../apps/server/src/content-migration.ts';
import { beforeIndex } from './seed.ts';
import { rehearseMigration, latency } from './migration.ts';
import { drainBacklog, interruptBuild } from './stress.ts';

const args = process.argv.slice(2);
const stress = args.at(-1) === '--stress';
if (stress) args.pop();
assert.ok(args.length <= 1, 'Expected [people] [--stress]');
const people = Number(args[0] ?? 10000);
assert.ok(Number.isInteger(people) && people >= 100 && people <= 10000, 'Expected 100 to 10000 people');
assert.ok(
  process.env.PIN_TEST_ENV_FILE &&
    /^\d+$/.test(process.env.PIN_TEST_DB_PORT ?? '') &&
    !process.env.PIN_TEST_ROOT_DATABASE_URL,
  'Specify a synthetic PIN_TEST_ENV_FILE and local PIN_TEST_DB_PORT only',
);
process.env.PIN_DB_POOL_MAX = '16';

const service = await TestService.start({}, async pool => {
  const settings = (
    await pool.query("SELECT current_setting('server_version') AS postgres,current_setting('fsync') AS fsync")
  ).rows[0];
  const start = performance.now();
  await beforeIndex(pool, people);
  const bytes = Number((await pool.query("SELECT pg_total_relation_size('records') AS bytes")).rows[0].bytes);
  console.log(
    JSON.stringify({
      ...settings,
      people,
      conversations: people * 10,
      runs: people * 100,
      bytes,
      seedMs: Math.round(performance.now() - start),
    }),
  );
  if (stress) console.log(JSON.stringify(await interruptBuild(pool)));
  const migration = await rehearseMigration(pool);
  console.log(JSON.stringify({ migration }));
  assert.equal(migration.maxWaiting, 0, 'a relation lock blocked traffic');
});
try {
  const started = performance.now();
  assert.deepEqual(await encryptLegacyContent(service.c.store), {});
  console.log(JSON.stringify({ sealedScanMs: Math.round(performance.now() - started) }));
  await exercise();
  if (stress) console.log(JSON.stringify(await drainBacklog(service.c)));
} finally {
  await service.close();
}

async function exercise() {
  const store = service.c.store;
  const admin = await service.login('admin');
  const employee = await service.login('employee');
  await service.enableTestModel(admin);
  async function chat() {
    const created = await service.request('POST', '/runs', employee, {
      model: 'test',
      preset: 'general',
      mode: 'chat',
      input: 'Synthetic exercise',
    });
    assert.equal(created.status, 200);
    const run = await untilTerminal(service, employee, created.body.id);
    assert.equal(run.status, 'completed');
    return run;
  }
  async function changePolicy(defaultDays: number) {
    const { version, chat, agentRun, telemetry, backupDays } = (
      await service.request('GET', '/retention/policy', admin)
    ).body;
    const updated = await service.request('PUT', '/retention/policy', admin, {
      version,
      chat: { ...chat, defaultDays },
      agentRun,
      telemetry,
      backupDays,
      password: service.password,
      reason: 'Synthetic workload',
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.version, version + 1);
  }
  const reading = await chat();
  const erasing = await chat();
  const resuming = await chat();
  const prior = await store.get('run', resuming.id, demoScope);
  await store.put('run', { ...prior, status: 'interrupted' }, demoScope);
  const reads: number[] = [];
  const trail: number[] = [];
  let waiting = 0;
  let done = false;
  async function sample(values: number[], operation: () => Promise<void>) {
    do {
      const start = performance.now();
      await operation();
      values.push(performance.now() - start);
      await delay(50);
    } while (!done);
  }
  async function read() {
    const detail = await service.request('GET', '/conversations/' + reading.conversationId, employee);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.runs[0].id, reading.id);
  }
  async function append() {
    await store.event({ workspace: 'demo', id: 'employee' }, 'search.performed', {
      hits: 0,
      kinds: {},
      reviewRunIds: [],
    });
    const locks = await store.pool
      .query(`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted AND locktype='advisory'
      AND database=(SELECT oid FROM pg_database WHERE datname=current_database())`);
    waiting = Math.max(waiting, locks.rows[0].n);
  }
  async function sweep() {
    const start = performance.now();
    const removed = await new RetentionSweep(service.c).sweepOnce();
    return { removed, elapsedMs: Math.round(performance.now() - start) };
  }
  async function modify() {
    try {
      // Pause the first sweep on a real row lock, before it takes the Trail lock. Time the
      // second pass separately without the barrier. No race against authentication or the CPU.
      let first: ReturnType<typeof sweep> | undefined;
      const competing = await store.transaction(async tx => {
        const held = await tx.query("SELECT id FROM records WHERE workspace='demo' AND id=$1 FOR UPDATE", [
          resuming.id,
        ]);
        assert.equal(held.rowCount, 1);
        first = sweep();
        const started = performance.now();
        while (
          !(
            await tx.query(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
          AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`)
          ).rowCount
        ) {
          assert.ok(performance.now() - started < 120000, 'no sweep reached the stamp barrier');
          await tx.query('SELECT pg_stat_clear_snapshot()');
          await delay(20);
        }
        const other = await sweep();
        assert.equal(other.removed, 0);
        const [resume, erase] = await Promise.all([
          service.request('POST', '/runs/' + resuming.id + '/resume', employee),
          service.request('DELETE', '/conversations/' + erasing.conversationId + '/content', employee, {
            password: service.password,
          }),
          changePolicy(120),
        ]);
        assert.equal(erase.status, 200);
        assert.equal(resume.status, 409);
        assert.match(resume.body.error, /busy/);
        return other;
      });
      const deferred = await first!;
      assert.equal(deferred.removed, 0, 'policy extension must protect previously due conversations');
      assert.ok(await store.get('conversation', 'chat-1', demoScope));
      assert.equal((await store.get('run', resuming.id, demoScope))?.status, 'interrupted');
      assert.ok((await store.get('run', erasing.id, demoScope))?.erased);
      await changePolicy(90);
      const [expiry, retried] = await Promise.all([
        sweep(),
        service.request('POST', '/runs/' + resuming.id + '/resume', employee),
      ]);
      assert.equal(retried.status, 200);
      assert.equal(retried.body.resumeCount, 1);
      assert.equal((await untilTerminal(service, employee, resuming.id)).status, 'completed');
      assert.equal(expiry.removed, 220);
      assert.equal(await store.get('conversation', 'chat-1', demoScope), undefined);
      const marks = await store.pool.query(`SELECT count(DISTINCT data->>'id')::int AS ids,count(*)::int AS total
        FROM events WHERE workspace='demo' AND type='retention.expired'`);
      assert.deepEqual(marks.rows[0], { ids: 220, total: 220 });
      return { deferred, competing, expiry };
    } finally {
      done = true;
    }
  }
  const [results] = await Promise.all([
    modify(),
    sample(trail, append),
    ...Array.from({ length: 8 }, () => sample(reads, read)),
  ]);
  console.log(
    JSON.stringify({
      ...results,
      maxAdvisoryWaiting: waiting,
      conversationReads: latency(reads),
      trail: latency(trail),
      peakKiB: process.resourceUsage().maxRSS,
    }),
  );
}
