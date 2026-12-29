import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { describeTarget, fail, type Target } from './target.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** Prints what a reset destroys before it does anything. Counts only; no content is read. */
export async function announceReset(target: Target) {
  const events = await countEvents(target);
  const files = existsSync(target.artifactDir) ? (await readdir(target.artifactDir)).length : 0;
  console.log(`DESTRUCTIVE RESET of the ${describeTarget(target)}`);
  console.log(`  - drops database "${target.database}" with its ${events} Trail events and every record in it`);
  console.log(`  - empties ${target.artifactDir} (${files} entries)`);
  console.log('  - keeps the content KEK; content keys disappear with the database, so old chat content is unreadable');
  if (anchorFile())
    console.log(`  - retires the signed anchors of the old chain into ${retiredDir()} (kept, not deleted)`);
  if (target.kind === 'tunnel')
    console.log(
      '  - the VPS artifact volume is NOT touched through a tunnel; use the container route for a complete reset',
    );
}

async function countEvents(target: Target) {
  const client = new pg.Client({ connectionString: target.rootUrl });
  try {
    await client.connect();
    return Number((await client.query('SELECT count(*) AS n FROM events')).rows[0].n);
  } catch {
    return 0;
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** Drops and recreates the database, migrates it, and empties the artifact directory. */
export async function resetTarget(target: Target) {
  await recreateDatabase(target);
  migrate(target);
  await emptyDirectory(target.artifactDir);
  await retireAnchors();
}

// Signed anchors outside the database outlive it on purpose: against them, a new chain reads as a rewrite. A
// confirmed reset is a deliberate new history, so the old export moves aside (kept for audit) and anchoring starts over.
const anchorFile = () => {
  const dir = process.env.PIN_ANCHOR_DIR;
  return dir && existsSync(join(dir, 'anchors.jsonl')) ? join(dir, 'anchors.jsonl') : undefined;
};
const retiredDir = () => join(process.env.PIN_ANCHOR_DIR ?? '', 'retired');

export async function retireAnchors() {
  const file = anchorFile();
  if (!file) return;
  await mkdir(retiredDir(), { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '');
  await rename(file, join(retiredDir(), `anchors-before-reset-${stamp}.jsonl`));
}

async function recreateDatabase(target: Target) {
  const maintenance = new URL(target.rootUrl);
  maintenance.pathname = '/postgres';
  const client = new pg.Client({ connectionString: maintenance.href });
  await client.connect();
  try {
    // The name was validated as a plain identifier when the target was resolved.
    await client.query(`DROP DATABASE IF EXISTS "${target.database}" WITH (FORCE)`);
    await client.query(`CREATE DATABASE "${target.database}"`);
  } finally {
    await client.end();
  }
}

/** The same migration the deploy runs: schema, the runtime role and its least-privilege grants. */
function migrate(target: Target) {
  // The production image runs this script compiled, without tsx, and ships the compiled migration; a checkout runs
  // the TypeScript source (a stale local dist/ must never win there).
  const compiled = !process.execArgv.join(' ').includes('tsx');
  const args = compiled ? [join(root, 'dist/deploy/migrate.js')] : ['--import', 'tsx', join(root, 'deploy/migrate.ts')];
  const result = spawnSync(process.execPath, args, {
    cwd: root,
    stdio: 'inherit',
    env: {
      ...process.env,
      DATABASE_URL: target.rootUrl,
      PIN_APP_DB_PASSWORD: new URL(target.appUrl).password,
      PIN_CONTENT_KEK_FILE: target.kekFile,
    },
  });
  if (result.status !== 0) fail('Migration failed after the reset; the database is empty. Fix the cause and re-run.');
}

/** Keeps the directory itself: on the server it is a volume mount point. */
export async function emptyDirectory(dir: string) {
  const path = resolve(dir);
  if (path === '/' || path === resolve(process.env.HOME ?? '/nonexistent') || path === root)
    fail(`Refusing to empty ${path}`);
  await mkdir(path, { recursive: true, mode: 0o700 });
  for (const entry of await readdir(path)) await rm(join(path, entry), { recursive: true, force: true });
}
