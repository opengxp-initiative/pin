import type pg from 'pg';
import { mkdtemp, copyFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { defaultMigrationsDir, Migrations } from '../../apps/server/src/migrations.ts';

/** Seed a fresh disposable database at the last schema before the thread index. */
export async function beforeIndex(pool: pg.Pool, people: number) {
  const dir = await mkdtemp(join(tmpdir(), 'pin-0022-'));
  try {
    for (const migration of (await new Migrations(pool).files()).slice(0, 22)) {
      const file = migration.name + '.sql';
      await copyFile(new URL(file, defaultMigrationsDir), join(dir, file));
    }
    await new Migrations(pool, pathToFileURL(dir + '/')).apply();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  // Non-login identities and payload padding model cardinality and row width. No prompt or keys.
  await pool.query(
    `INSERT INTO records (id,kind,workspace,data)
    SELECT 'person-'||n,'user','demo',jsonb_build_object('id','person-'||n,'name','Sample '||n,'workspace','demo')
    FROM generate_series(1,$1::int) n`,
    [people],
  );
  for (let offset = 0; offset < people * 10; offset += 5000) {
    await pool.query(
      `WITH threads AS (
      SELECT n, 'chat-'||n AS cid, 'person-'||((n-1)%$3+1) AS actor,
        date_trunc('day',now()) - CASE WHEN n<=20 THEN interval '100 days' ELSE interval '1 day' END AS started
        FROM generate_series($1::int,$2::int) n
    ), turns AS (
      SELECT threads.*, CASE WHEN i=0 THEN cid ELSE 'turn-'||n||'-'||i END AS id, i,
        started + i*interval '1 second' AS created FROM threads CROSS JOIN generate_series(0,10) i
    )
    INSERT INTO records (id,kind,workspace,data,retention_class,retain_until)
    SELECT id, CASE WHEN i=0 THEN 'conversation' ELSE 'run' END, 'demo',
      jsonb_build_object('id',id,'actorId',actor,'workspace','demo','mode','chat',
        'createdAt',to_char(created AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) ||
      CASE WHEN i=0 THEN '{}'::jsonb ELSE jsonb_build_object(
        'profile','ordinary','preset','general','status','completed','conversationId',cid,'padding',repeat('x',768)) END,
      'chat', started + interval '10 seconds' + interval '90 days' FROM turns`,
      [offset + 1, Math.min(offset + 5000, people * 10), people],
    );
  }
  await pool.query("INSERT INTO records (id,kind,workspace,data) VALUES ('scale-writer','probe','demo','{}')");
  await pool.query('ANALYZE records');
}
