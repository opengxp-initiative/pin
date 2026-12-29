import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { cp, mkdtemp, readdir, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { Migrations, applyRuntimeGrants, defaultMigrationsDir } from '../apps/server/src/migrations.ts';
import { Store, demoScope } from '../apps/server/src/store.ts';
import { createServer } from '../apps/server/src/index.ts';
import { Usecases } from '../apps/server/src/usecases.ts';
import { readTrail } from '../apps/server/src/trail-view.ts';
import { TestService, ensureRuntimeRole, testEvent } from './harness.ts';

const env = Object.fromEntries(
  readFileSync(process.env.PIN_TEST_ENV_FILE ?? 'secrets/deploy.env', 'utf8')
    .trim()
    .split('\n')
    .map(l => {
      const i = l.indexOf('=');
      return [l.slice(0, i), l.slice(i + 1)];
    }),
);
const root =
  process.env.PIN_TEST_ROOT_DATABASE_URL ??
  `postgres://pin:${env.PIN_DB_PASSWORD}@127.0.0.1:${process.env.PIN_TEST_DB_PORT ?? 55432}/pin`;
const withDatabase = (url: string, database: string, user?: string) => {
  const parsed = new URL(url);
  parsed.pathname = '/' + database;
  if (user) {
    parsed.username = user;
    parsed.password = env.PIN_APP_DB_PASSWORD;
  }
  return parsed.toString();
};

const created: string[] = [];
const dirs: string[] = [];
let rootPool: pg.Pool;
before(async () => {
  rootPool = new pg.Pool({ connectionString: root, max: 2 });
  await ensureRuntimeRole({ pool: rootPool }, env.PIN_APP_DB_PASSWORD);
});
after(async () => {
  for (const name of created) await rootPool.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await rootPool.end();
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function freshDatabase() {
  const name = 'pin_mig_' + randomBytes(6).toString('hex');
  await rootPool.query(`CREATE DATABASE ${name}`);
  created.push(name);
  return { name, pool: new pg.Pool({ connectionString: withDatabase(root, name), max: 4 }) };
}

async function copyMigrations(only?: number) {
  const dir = await mkdtemp(join(tmpdir(), 'pin-migrations-'));
  dirs.push(dir);
  await cp(defaultMigrationsDir, dir, { recursive: true });
  if (only) for (const file of await readdir(dir)) if (Number(file.slice(0, 4)) > only) await rm(join(dir, file));
  return new URL(`file://${dir}/`);
}

const actor = { workspace: 'demo', id: 'admin' };
const trailStore = (pool: pg.Pool) => Object.assign(new Store(root), { pool });

const LEGACY_SCHEMA = `CREATE TABLE IF NOT EXISTS records (id text PRIMARY KEY, kind text NOT NULL, workspace text NOT NULL, tenant text NOT NULL DEFAULT 'demo-org', data jsonb NOT NULL);
  ALTER TABLE records ADD COLUMN IF NOT EXISTS tenant text NOT NULL DEFAULT 'demo-org';
  CREATE INDEX IF NOT EXISTS records_kind ON records(kind,workspace);
  CREATE TABLE IF NOT EXISTS events (seq bigserial PRIMARY KEY, workspace text NOT NULL, run_id text, actor_id text NOT NULL, type text NOT NULL, data jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE IF NOT EXISTS reservations (id text PRIMARY KEY, run_id text NOT NULL, amount numeric NOT NULL CHECK(amount>=0), actual numeric, status text NOT NULL, data jsonb NOT NULL);
  CREATE TABLE IF NOT EXISTS schema_version (version integer PRIMARY KEY, applied_at timestamptz DEFAULT now());
  INSERT INTO schema_version(version) VALUES(1) ON CONFLICT DO NOTHING`;

// @req FR-23
test('a fresh database migrates to the latest version and re-running is a no-op', async () => {
  const { pool } = await freshDatabase();
  const migrations = new Migrations(pool);
  const files = await migrations.files();
  assert.ok(files.length >= 3);
  assert.deepEqual(
    await migrations.apply(),
    files.map(f => f.name),
  );
  await migrations.verify();
  const rows = (await pool.query('SELECT version,name,checksum FROM schema_version ORDER BY version')).rows;
  assert.deepEqual(
    rows.map(r => r.name),
    files.map(f => f.name),
  );
  assert.deepEqual(await migrations.apply(), []);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM schema_version')).rows[0].n, files.length);
  await pool.end();
});

// @req FR-23 M5-5 INV-07
test('a legacy version-1 database upgrades and keeps its Trail rows and hashes', async () => {
  const { pool } = await freshDatabase();
  await pool.query(LEGACY_SCHEMA);
  await pool.query(await readFile(new URL('0002_trail_protection.sql', defaultMigrationsDir), 'utf8'));
  const store = trailStore(pool);
  for (const n of [1, 2, 3]) await store.event(actor, testEvent('legacy.event'), { n });
  // The legacy schema keys records by id alone, so rows are inserted directly.
  await pool.query(
    `INSERT INTO records(id,kind,workspace,data) VALUES('r1','usecase-revision','demo','{"id":"r1"}'),('run-1','run','demo','{"id":"run-1"}')`,
  );
  await pool.query(
    `INSERT INTO reservations(id,run_id,amount,status,data) VALUES('res-1','run-1',0.5,'held','{}'),('res-orphan','run-gone',0.1,'held','{}')`,
  );
  const before = (await pool.query('SELECT seq,prev_hash,hash,payload_text FROM events ORDER BY seq')).rows;
  assert.equal(before.length, 3);
  const migrations = new Migrations(pool);
  await assert.rejects(migrations.verify(), /outdated/);
  await migrations.apply();
  await migrations.verify();
  assert.deepEqual((await pool.query('SELECT seq,prev_hash,hash,payload_text FROM events ORDER BY seq')).rows, before);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM records')).rows[0].n, 2);
  const scoped = (await pool.query('SELECT id,workspace,tenant FROM reservations ORDER BY id')).rows;
  assert.deepEqual(scoped, [
    { id: 'res-1', workspace: 'demo', tenant: 'demo-org' },
    { id: 'res-orphan', workspace: 'demo', tenant: 'demo-org' },
  ]);
  await pool.query(
    `INSERT INTO records(id,kind,workspace,tenant,data) VALUES('r1','usecase-revision','other','org-2','{}')`,
  );
  await assert.rejects(
    pool.query(`INSERT INTO records(id,kind,workspace,data) VALUES('r1','usecase-revision','demo','{}')`),
    /duplicate key/,
  );
  assert.equal((await pool.query('SELECT checksum FROM schema_version WHERE version=1')).rows[0].checksum.length, 64);
  await store.event(actor, testEvent('after.upgrade'), {});
  assert.equal((await store.events('demo')).length, 4);
  await pool.end();
});

// @req FR-23
test('a changed applied migration is refused', async () => {
  const { pool } = await freshDatabase();
  const dir = await copyMigrations();
  const migrations = new Migrations(pool, dir);
  await migrations.apply();
  await writeFile(new URL('0003_event_cursor_indexes.sql', dir), '-- edited after apply\n');
  await assert.rejects(migrations.apply(), /has changed/);
  await assert.rejects(migrations.verify(), /has changed/);
  await pool.end();
});

// @req FR-23
test('a failed migration rolls back and is retried', async () => {
  const { pool } = await freshDatabase();
  const dir = await copyMigrations();
  const latest = (await new Migrations(pool, dir).files()).length;
  const broken = String(latest + 1).padStart(4, '0') + '_broken';
  await writeFile(new URL(broken + '.sql', dir), 'CREATE TABLE half_done (id int); SELECT 1/0;\n');
  const migrations = new Migrations(pool, dir);
  await assert.rejects(migrations.apply(), new RegExp(broken + ' failed'));
  assert.equal((await pool.query(`SELECT to_regclass('half_done') AS t`)).rows[0].t, null);
  assert.equal((await pool.query('SELECT max(version) AS v FROM schema_version')).rows[0].v, latest);
  await pool.end();
});

// @req M0-2 INV-07
test('the runtime role cannot rewrite the Trail', async () => {
  const { name, pool } = await freshDatabase();
  await new Migrations(pool).apply();
  await applyRuntimeGrants(pool, 'pin_app');
  const store = trailStore(pool);
  await store.event(actor, testEvent('seed'), {});
  const app = new pg.Pool({ connectionString: withDatabase(root, name, 'pin_app'), max: 1 });
  await assert.rejects(app.query(`UPDATE events SET type='x'`), /permission denied/);
  await assert.rejects(app.query('DELETE FROM events'), /permission denied/);
  await assert.rejects(app.query('TRUNCATE events'), /permission denied/);
  await assert.rejects(
    app.query(`INSERT INTO events(workspace,actor_id,type,data) VALUES('demo','a','t','{}')`),
    /permission denied/,
  );
  await assert.rejects(app.query('DELETE FROM records'), /permission denied/);
  await assert.rejects(app.query('INSERT INTO schema_version(version) VALUES(99)'), /permission denied/);
  assert.equal(
    (await app.query('SELECT * FROM pin_append_event($1,$2,$3,$4,$5)', ['demo', null, 'a', 't', '{"data":{}}']))
      .rowCount,
    1,
  );
  await app.end();
  await pool.end();
});

// @req FR-23
test('the runtime refuses to start on an outdated or unmigrated schema', async () => {
  const empty = await freshDatabase();
  await assert.rejects(new Migrations(empty.pool).verify(), /outdated/);
  const partial = await freshDatabase();
  await new Migrations(partial.pool, await copyMigrations(1)).apply();
  await assert.rejects(new Migrations(partial.pool).verify(), /0002_trail_protection is not applied/);
  const previous = process.env.DATABASE_URL;
  const previousKek = process.env.PIN_CONTENT_KEK_FILE;
  const kekDir = await mkdtemp(join(tmpdir(), 'pin-kek-'));
  await writeFile(join(kekDir, 'kek'), randomBytes(32));
  process.env.DATABASE_URL = withDatabase(root, partial.name);
  process.env.PIN_CONTENT_KEK_FILE = join(kekDir, 'kek');
  try {
    await assert.rejects(createServer(), /Database schema is outdated/);
  } finally {
    process.env.DATABASE_URL = previous;
    if (previousKek === undefined) delete process.env.PIN_CONTENT_KEK_FILE;
    else process.env.PIN_CONTENT_KEK_FILE = previousKek;
    await rm(kekDir, { recursive: true, force: true });
  }
  // The runtime must not have repaired anything.
  await assert.rejects(new Migrations(partial.pool).verify(), /outdated/);
  await empty.pool.end();
  await partial.pool.end();
});

// @req M5-3
test('Store.events limits in SQL and trail paging skips invisible rows', async () => {
  const { pool } = await freshDatabase();
  await new Migrations(pool).apply();
  const store = trailStore(pool);
  const bob = { workspace: 'demo', id: 'bob' };
  for (let n = 1; n <= 12; n++)
    await store.event(n % 3 === 0 ? actor : bob, testEvent(n % 3 === 0 ? 'login' : 'policy.updated'), {
      n,
      reason: 'Synthetic change',
    });
  assert.equal((await store.events('demo', undefined, 0, undefined, 5)).length, 5);
  assert.deepEqual(
    (await store.events('demo', undefined, 5, undefined, 3)).map(e => e.seq),
    [6, 7, 8],
  );
  assert.equal((await store.events('demo')).length, 12);
  // Viewer 'admin' sees own events (n=3,6,9,12) and bob's governance events.
  const viewer = { workspace: 'demo', id: 'admin', role: 'admin' };
  const all = await readTrail(store, viewer, 0, 100, 4);
  assert.equal(all.length, 12);
  const first = await readTrail(store, viewer, 0, 5, 2);
  assert.deepEqual(
    first.map(e => e.seq),
    [1, 2, 3, 4, 5],
  );
  const next = await readTrail(store, viewer, first.at(-1)!.seq, 5, 2);
  assert.deepEqual(
    next.map(e => e.seq),
    [6, 7, 8, 9, 10],
  );
  const employee = { workspace: 'demo', id: 'carol', role: 'employee' };
  assert.deepEqual(await readTrail(store, employee, 0, 5, 2), []);
  const bobView = await readTrail(store, { workspace: 'demo', id: 'bob', role: 'employee' }, 0, 3, 2);
  assert.deepEqual(
    bobView.map(e => e.seq),
    [1, 2, 4],
  );
  await pool.end();
});

// @req FR-23 M5-5
test('an interrupted legacy use-case migration recovers on the next start', async () => {
  const service = await TestService.start();
  try {
    const { store } = service.c;
    const legacy = {
      id: 'legacy-case',
      workspace: 'demo',
      name: 'Legacy case',
      classification: 'ordinary',
      rationale: 'Early single-record use case.',
      reviewers: ['reviewer'],
      status: 'approved',
      approvedBy: 'admin',
      version: 1,
      owner: 'admin',
    };
    // Written by SQL: the legacy shape predates the data dictionary and the store refuses it.
    await store.pool.query(`INSERT INTO records(id,kind,workspace,tenant,data) VALUES($1,'usecase',$2,$3,$4)`, [
      legacy.id,
      demoScope.workspace,
      demoScope.tenant,
      legacy,
    ]);
    // What an earlier crashed start left behind: the protected revision, with a different timestamp, but no head update.
    const stale = {
      name: legacy.name,
      classification: legacy.classification,
      rationale: legacy.rationale,
      reviewers: legacy.reviewers,
      id: 'usecase:legacy-case:v1',
      usecaseId: 'legacy-case',
      version: 1,
      workspace: 'demo',
      reason: 'Migrated approved use case',
      proposedBy: 'admin',
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    await store.put('usecase-revision', stale, demoScope);
    await new Usecases(service.c).seed(demoScope);
    const head = await store.get('usecase', 'legacy-case', demoScope);
    assert.deepEqual(head?.versions['1'].status, 'approved');
    assert.equal(head?.approvedVersion, 1);
    assert.deepEqual(await store.get('usecase-revision', 'usecase:legacy-case:v1', demoScope), stale);
    // A further start is a no-op.
    await new Usecases(service.c).seed(demoScope);
    assert.deepEqual(await store.get('usecase', 'legacy-case', demoScope), head);
  } finally {
    await service.close();
  }
});

// @req FR-23 FR-02
test('0022 makes emails unique per workspace, and reports existing duplicates instead of failing the deploy', async () => {
  const user = (id: string, workspace: string, email: string) =>
    `('${id}','user','${workspace}','{"email":"${email}"}'::jsonb)`;
  const insert = (rows: string[]) => `INSERT INTO records(id,kind,workspace,data) VALUES ${rows.join(',')}`;
  // Duplicates already in the data: case and full-width variants of one address in one workspace.
  const dirty = await freshDatabase();
  await new Migrations(dirty.pool, await copyMigrations(21)).apply();
  await dirty.pool.query(
    insert([
      user('u1', 'w1', 'kim@corp.example'),
      user('u2', 'w1', 'ＫＩＭ@corp.example'),
      user('u3', 'w2', 'kim@corp.example'),
    ]),
  );
  assert.deepEqual(await new Migrations(dirty.pool).apply(), [
    '0022_user_email_unique',
    '0023_conversation_runs',
    '0024_app_token_expiry',
  ]);
  const finding = (await dirty.pool.query('SELECT finding FROM pin_migration_findings')).rows[0].finding;
  assert.deepEqual(finding.duplicateEmails, [{ workspace: 'w1', email: 'kim@corp.example', users: ['u1', 'u2'] }]);
  const index = `SELECT 1 FROM pg_indexes WHERE indexname='records_user_email'`;
  assert.equal((await dirty.pool.query(index)).rowCount, 0);
  await dirty.pool.end();
  // Clean data: the index is created and refuses a variant of an existing address in the same workspace only.
  const clean = await freshDatabase();
  await new Migrations(clean.pool).apply();
  await clean.pool.query(insert([user('v1', 'w1', 'lee@corp.example'), user('v2', 'w2', 'lee@corp.example')]));
  await assert.rejects(clean.pool.query(insert([user('v3', 'w1', 'LEE@corp.example')])), /records_user_email/);
  await clean.pool.end();
});

// @req FR-23
test('an unrelated index cannot stand in for an interrupted online migration', async t => {
  const { pool } = await freshDatabase();
  t.after(() => pool.end());
  await new Migrations(pool, await copyMigrations(22)).apply();
  const next = new Migrations(pool, await copyMigrations(23));
  await pool.query("INSERT INTO records(id,workspace,kind,data) VALUES ('probe','demo','run','{}')");
  await pool.query('CREATE INDEX records_conversation_runs ON records(id)');
  await assert.rejects(next.apply(), /records_conversation_runs/);
  assert.equal((await pool.query('SELECT 1 FROM schema_version WHERE version=23')).rowCount, 0);
  await pool.query('DROP INDEX records_conversation_runs');
  // Simulate process loss after CREATE INDEX and before the ledger commit.
  await pool.query((await next.files()).at(-1)!.sql);
  assert.deepEqual(await next.apply(), ['0023_conversation_runs']);
  await next.verify();
});

// @req FR-23
test('the conversation index builds without queuing an ordinary writer behind it', async t => {
  const { pool } = await freshDatabase();
  t.after(() => pool.end());
  await new Migrations(pool, await copyMigrations(22)).apply();
  const blocker = await pool.connect();
  const writer = await pool.connect();
  await blocker.query('BEGIN');
  await blocker.query("INSERT INTO records(id,workspace,kind,data) VALUES ('probe','demo','run','{}')");
  const applying = new Migrations(pool, await copyMigrations(23)).apply();
  try {
    // An open writer holds the build at its first wait. A second writer must still get in.
    const start = Date.now();
    while (
      !(
        await pool.query(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
        AND wait_event_type='Lock' AND query LIKE '%CREATE INDEX%records_conversation_runs%'`)
      ).rowCount
    ) {
      assert.ok(Date.now() - start < 10000, 'index build never waited on the first writer');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    await writer.query("SET lock_timeout='500ms'");
    await writer.query("INSERT INTO records(id,workspace,kind,data) VALUES ('second','demo','run','{}')");
  } finally {
    await blocker.query('COMMIT');
    blocker.release();
    writer.release(true);
    await applying;
  }
});
