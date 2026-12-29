import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

// @req FR-25 INV-02
test('Pi installation check is read-only and refuses version drift, shadow copies and shrinkwraps', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-install-'));
  const check = () =>
    execFileSync(process.execPath, [resolve('scripts/check-pi-dependencies.mjs')], { cwd, stdio: 'pipe' });
  const put = (path: string, value: string) => writeFileSync(join(cwd, path), value);
  const agent = 'node_modules/@earendil-works/pi-coding-agent';
  const lock = readFileSync('package-lock.json', 'utf8');
  try {
    put('package-lock.json', lock);
    for (const name of [
      '@earendil-works/pi-ai',
      '@earendil-works/pi-schema',
      '@earendil-works/pi-coding-agent',
      'minimatch',
      'brace-expansion',
      'undici',
    ]) {
      const dir = 'node_modules/' + name;
      mkdirSync(join(cwd, dir), { recursive: true });
      put(dir + '/package.json', readFileSync(dir + '/package.json', 'utf8'));
    }
    check();
    assert.equal(readFileSync(join(cwd, 'package-lock.json'), 'utf8'), lock);
    put(agent + '/npm-shrinkwrap.json', '{}');
    assert.throws(check, /shrinkwrap/);
    rmSync(join(cwd, agent, 'npm-shrinkwrap.json'));
    mkdirSync(join(cwd, agent, 'node_modules/undici'), { recursive: true });
    assert.throws(check, /nested dependency/);
    put(agent + '/package.json', '{"version":"0.0.0"}');
    assert.throws(check, /expected @earendil-works/);
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
});
