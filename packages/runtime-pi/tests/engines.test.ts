import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { engineIdentity, runtimeEngineName } from '../index.ts';
import { engine, recorder, testRoute } from '../testing.ts';

// @req FR-25
test('PIN_RUNTIME_ENGINE selects pi by default, pin on request, and refuses anything else', () => {
  assert.equal(runtimeEngineName(undefined), 'pi');
  assert.equal(runtimeEngineName(''), 'pi');
  assert.equal(runtimeEngineName('pi'), 'pi');
  assert.equal(runtimeEngineName('pin'), 'pin');
  assert.throws(() => runtimeEngineName('goose'), /must be "pi" or "pin"/);
});

// @req FR-25 INV-02
test('the recorded Pi identity matches the installed, exactly pinned package', () => {
  const installed = JSON.parse(
    readFileSync(
      new URL('../../../node_modules/@earendil-works/pi-coding-agent/package.json', import.meta.url),
      'utf8',
    ),
  );
  assert.equal(engineIdentity.pi, `${installed.name}@${installed.version}`);
  assert.notEqual(engineIdentity.pin, engineIdentity.pi);
});

// @req FR-25 INV-03
test('the in-house loop refuses a session snapshot written by another engine', async () => {
  const pi = await engine('pi', { allowTestProvider: true }).run(
    { runId: 'pi-snapshot', input: 'hello', ...testRoute, preset: 'general' },
    recorder().callbacks,
  );
  await assert.rejects(
    engine('pin', { allowTestProvider: true }).run(
      { runId: 'cross', input: 'again', ...testRoute, preset: 'general', sessionEntries: pi.sessionEntries },
      recorder().callbacks,
    ),
    /another runtime engine/,
  );
});
