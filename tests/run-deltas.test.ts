import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DeltaCoalescer } from '../apps/server/src/run-deltas.ts';
import { resumeCheck } from '../apps/server/src/run-resume.ts';
import { replayClasses } from '../apps/server/src/qualification-config.ts';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function recorder() {
  const writes: Array<[string, unknown]> = [];
  return { writes, write: async (type: string, data: unknown) => void writes.push([type, data]) };
}

// @req INV-03
test('streamed text is stored as one event per flush, in stream order, and nothing is left pending', async () => {
  const { writes, write } = recorder();
  const trail = new DeltaCoalescer(write, 20);
  for (const delta of ['Hel', 'lo', ' ']) await trail.event('text_delta', { delta });
  assert.equal(writes.length, 0, 'deltas wait for the flush interval');
  await sleep(40);
  assert.deepEqual(writes, [['text_delta', { delta: 'Hello ' }]]);

  await trail.event('text_delta', { delta: 'wor' });
  await trail.event('tool_execution_start', { toolName: 'source_search' });
  await trail.event('text_delta', { delta: 'ld' });
  await trail.close();
  assert.deepEqual(writes.slice(1), [
    ['text_delta', { delta: 'wor' }],
    ['tool_execution_start', { toolName: 'source_search' }],
    ['text_delta', { delta: 'ld' }],
  ]);
});

// @req INV-03
test('a failed Trail write fails the run instead of being skipped', async () => {
  let fail = true;
  const trail = new DeltaCoalescer(async () => {
    if (fail) throw new Error('database down');
  }, 5);
  await trail.event('text_delta', { delta: 'lost' });
  await sleep(20);
  fail = false;
  await assert.rejects(trail.event('turn_end', {}), /database down/);
  await assert.rejects(trail.close(), /database down/);
});

// @req FR-30 INV-03 INV-10
test('only an interrupted run whose started tools are all server-classed safe can be resumed', () => {
  const run = { status: 'interrupted', toolReplay: { source_search: 'safe', fixture_lookup: 'unsafe' } };
  const start = (toolName: string) => ({ type: 'tool_execution_start', data: { toolName } });

  assert.equal(resumeCheck(run, [], false).resumable, true);
  assert.deepEqual(resumeCheck(run, [start('source_search')], false), {
    resumable: true,
    reason: 'Started only replay-safe reads (source_search)',
    tools: { source_search: 'safe' },
  });
  assert.match(resumeCheck(run, [start('fixture_lookup')], false).reason, /never run again/);
  // A tool the run did not freeze a class for, or a run from before replay classes, is unsafe.
  assert.equal(resumeCheck(run, [start('shell')], false).resumable, false);
  assert.equal(resumeCheck({ status: 'interrupted' }, [start('source_search')], false).resumable, false);

  assert.equal(resumeCheck({ ...run, status: 'cancelled' }, [], false).resumable, false);
  assert.equal(resumeCheck({ ...run, status: 'failed' }, [], false).resumable, false);
  assert.equal(resumeCheck({ ...run, erased: true }, [], false).resumable, false);
  assert.equal(resumeCheck({ ...run, resumeCount: 2 }, [], false).resumable, false);
  assert.equal(resumeCheck(run, [], true).resumable, false, 'a later run continued the conversation');
  assert.equal(resumeCheck(run, [{ type: 'command.admitted' }], false).resumable, false);
});

// @req INV-10
test('replay classes are set by the server; unknown tools default to unsafe', () => {
  assert.deepEqual(replayClasses(['source_search', 'fixture_lookup', 'unknown_tool']), {
    source_search: 'safe',
    fixture_lookup: 'safe',
    unknown_tool: 'unsafe',
  });
});
