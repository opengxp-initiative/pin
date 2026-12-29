import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// A stub `docker` stands in for the VPS containers; only file handling, retention and failure behaviour are tested.
function sandbox(dockerBody: string) {
  const root = mkdtempSync(join(tmpdir(), 'pin-backup-'));
  const bin = join(root, 'bin');
  const dir = join(root, 'backups');
  mkdirSync(bin);
  mkdirSync(dir);
  writeFileSync(join(bin, 'docker'), `#!/bin/sh\n${dockerBody}\n`);
  chmodSync(join(bin, 'docker'), 0o755);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, PIN_ON_HOST: '1', PIN_BACKUP_DIR: dir };
  return { dir, env };
}

function aged(dir: string, name: string, days: number) {
  const file = join(dir, name);
  writeFileSync(file, 'old');
  const when = new Date(Date.now() - days * 86400_000);
  utimesSync(file, when, when);
}

// @req M5-5 FR-36
test('backup writes the three files, prunes only expired Pin backups and keeps everything else', () => {
  const { dir, env } = sandbox('echo data');
  aged(dir, 'pin-20250101T000000Z.dump', 40);
  aged(dir, 'pin-artifacts-20250101T000000Z.tgz', 40);
  aged(dir, 'pin-checkpoint-20250101T000000Z.txt', 40);
  aged(dir, 'pin-20260901T000000Z.dump', 10);
  aged(dir, 'content-kek', 400);
  execFileSync('sh', ['deploy/backup.sh'], { env });
  const names = readdirSync(dir);
  assert.equal(
    names.filter(n => /^pin-.*\.(dump|tgz|txt)$/.test(n)).length,
    5,
    'three new files, the witness head logs and the 10-day-old dump',
  );
  assert.ok(
    names.some(n => /^pin-witness-heads-.*\.tgz$/.test(n)),
    'the witness head logs are kept, never its key',
  );
  assert.ok(names.includes('pin-20260901T000000Z.dump'));
  assert.ok(names.includes('content-kek'), 'unrelated files are never pruned');
  assert.ok(!names.some(n => n.includes('20250101')), 'expired backups are pruned');
});

// @req M5-5
test('a failed capture leaves no partial file and prunes nothing', () => {
  const { dir, env } = sandbox('exit 1');
  aged(dir, 'pin-20250101T000000Z.dump', 40);
  assert.throws(() => execFileSync('sh', ['deploy/backup.sh'], { env, stdio: 'pipe' }));
  assert.deepEqual(readdirSync(dir), ['pin-20250101T000000Z.dump']);
});

// @req M5-5
test('backup rejects a non-numeric retention', () => {
  const { dir, env } = sandbox('echo data');
  assert.throws(() =>
    execFileSync('sh', ['deploy/backup.sh'], { env: { ...env, PIN_BACKUP_KEEP_DAYS: '1;rm' }, stdio: 'pipe' }),
  );
  assert.ok(existsSync(dir));
});

// @req M5-5
test('restore-check latest fails clearly when no backup exists', () => {
  const { env } = sandbox('echo data');
  assert.throws(
    () => execFileSync('sh', ['deploy/restore-check.sh', 'latest'], { env, stdio: 'pipe' }),
    /No backup found|Command failed/,
  );
});

// A restore drill against a stub database: `rows` is what the restored events table returns for the checkpointed seqs.
function drill(checkpoint: string, rows: string) {
  const stub = `case "$*" in
  *'seq IN (5,9)'*) printf '${rows}' ;;
  *'WITH chain'*) echo '4|true' ;;
  *' -i '*) cat > /dev/null ;;
esac`;
  const { dir, env } = sandbox(stub);
  writeFileSync(join(dir, 'pin-20260101T000000Z.dump'), 'dump');
  writeFileSync(join(dir, 'pin-artifacts-20260101T000000Z.tgz'), 'archive');
  writeFileSync(join(dir, 'pin-checkpoint-20260101T000000Z.txt'), checkpoint);
  return execFileSync('sh', ['deploy/restore-check.sh', 'latest'], { env, stdio: 'pipe' }).toString();
}

// @req M5-5 FR-36
test('restore-check accepts a restored chain that holds every checkpointed head, in any order', () => {
  // `team2` sorts before `team|` bytewise but after it by workspace: the comparison must not depend on either order.
  assert.match(drill('team|5|aa\nteam2|9|bb\n', 'team2|9|bb\\nteam|5|aa\\n'), /Restored_trail_head_matches_checkpoint/);
});

// @req M5-5 FR-36
test('restore-check fails when a checkpointed head is missing or differs in the restored chain', () => {
  assert.throws(() => drill('team|5|aa\nteam2|9|bb\n', 'team|5|aa\\n'), /does not match the saved checkpoint/);
  assert.throws(() => drill('team|5|aa\nteam2|9|bb\n', 'team|5|aa\\nteam2|9|cc\\n'), /does not match/);
});

// @req M5-5
test('restore-check refuses a checkpoint whose sequence column is not numeric', () => {
  assert.throws(() => drill('team|5); DROP TABLE events; --|aa\n', ''), /checkpoint is malformed/);
});
