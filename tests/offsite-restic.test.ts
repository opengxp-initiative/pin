import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const hasRestic = spawnSync('restic', ['version']).status === 0;

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'pin-restic-'));
  const dir = join(root, 'backups');
  mkdirSync(dir);
  const names = [
    'pin-20261001T000000Z.dump',
    'pin-20261002T000000Z.dump',
    'pin-artifacts-20261002T000000Z.tgz',
    'content-kek',
  ];
  for (const name of names) writeFileSync(join(dir, name), name);
  const pw = join(root, 'pw');
  writeFileSync(pw, 'synthetic-password');
  chmodSync(pw, 0o600);
  const env = {
    ...process.env,
    PIN_RESTIC_ENV: join(root, 'none'),
    RESTIC_REPOSITORY: join(root, 'repo'),
    RESTIC_PASSWORD_FILE: pw,
    PIN_RESTIC_CHECK_DAY: String(new Date().getUTCDay() || 7),
  };
  return { dir, pw, env };
}

const run = (dir: string, env: NodeJS.ProcessEnv) =>
  spawnSync('sh', ['deploy/offsite-restic.sh', dir], { env, encoding: 'utf8' });

// @req M5-5 INV-13
test('restic hook copies only the latest set, never key material, and checks weekly', { skip: !hasRestic }, () => {
  const { dir, env } = setup();
  const r = run(dir, env);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /no errors were found/, 'weekly check ran');
  const files = execFileSync('restic', ['ls', 'latest'], { env, encoding: 'utf8' });
  assert.match(files, /pin-20261002T000000Z\.dump/);
  assert.match(files, /pin-artifacts-20261002T000000Z\.tgz/);
  assert.doesNotMatch(files, /20261001|content-kek/);
  assert.equal(run(dir, env).status, 0, 'second run reuses the repository');
});

// @req M5-5 INV-13
test('restic hook refuses a loose password file and an unset repository', () => {
  const { dir, pw, env } = setup();
  chmodSync(pw, 0o644);
  const loose = run(dir, env);
  assert.notEqual(loose.status, 0);
  assert.match(loose.stderr, /mode 600/);
  const unset = run(dir, { ...env, RESTIC_REPOSITORY: '' });
  assert.notEqual(unset.status, 0);
  assert.match(unset.stderr, /RESTIC_REPOSITORY/);
});

// @req M5-5 INV-13
test('restic hook ignores RESTIC_PASSWORD from the environment', { skip: !hasRestic }, () => {
  const { dir, env } = setup();
  const r = run(dir, { ...env, RESTIC_PASSWORD: 'other' });
  assert.equal(r.status, 0, r.stderr);
  const bad = spawnSync('restic', ['cat', 'config'], {
    env: { ...env, RESTIC_PASSWORD_FILE: '', RESTIC_PASSWORD: 'other' },
    encoding: 'utf8',
  });
  assert.notEqual(bad.status, 0, 'repository uses the file password, not the env one');
});
