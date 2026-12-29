import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isConnectionError, readableError } from '../apps/web/src/errors.ts';
import { collapseDeltas, visibleCount } from '../apps/web/src/trailRows.ts';
import { assistantPreset, chatRoute, defaultRoute } from '../apps/web/src/models.ts';
import { followRun } from '../apps/web/src/followRun.ts';

// @req FR-26
test('validation envelopes read as one sentence, never raw JSON', () => {
  const raw = JSON.stringify([{ expected: 'string', code: 'invalid_type', path: ['model'], message: 'Invalid input' }]);
  const text = readableError(new Error(raw));
  assert.match(text, /^Pin could not accept this request/);
  assert.doesNotMatch(text, /[\[\]{}"]/);
  assert.equal(readableError(new Error('Run not found')), 'Run not found');
});

// @req FR-26
test('only network and gateway failures count as connection errors', () => {
  assert.equal(isConnectionError(new TypeError('Load failed')), true);
  assert.equal(isConnectionError(Object.assign(new Error('x'), { status: 503 })), true);
  assert.equal(isConnectionError(Object.assign(new Error('x'), { status: 400 })), false);
  assert.equal(isConnectionError(new Error('Run not found')), false);
  assert.match(readableError(new TypeError('Load failed')), /could not reach/);
});

// @req FR-26
test('consecutive text deltas collapse into one row and leave the record count', () => {
  const at = (seq: number, type: string) => ({ seq, type });
  const rows = collapseDeltas([at(1, 'run.created'), at(2, 'text_delta'), at(3, 'text_delta'), at(4, 'run.completed')]);
  assert.deepEqual(
    rows.map(row => (row.kind === 'chunks' ? `chunks:${row.count}` : row.entry.type)),
    ['run.created', 'chunks:2', 'run.completed'],
  );
  assert.equal(visibleCount([at(1, 'a'), at(2, 'text_delta'), at(3, 'text_delta')]), 1);
});

// @req FR-26 INV-12
test('the default route is the server default, else a private route, never a hosted one by accident', () => {
  const route = (name: string, location: string) => ({ route: name, modelId: name, location }) as never;
  const profile = (defaults?: object) =>
    ({
      models: ['deepseek', 'spark/default'],
      modelRoutes: [route('deepseek', 'hosted'), route('spark/default', 'company-private')],
      defaultModels: defaults,
    }) as never;
  assert.equal(defaultRoute(profile(), 'chat')?.route, 'spark/default');
  assert.equal(defaultRoute(profile({ chat: 'deepseek' }), 'chat')?.route, 'deepseek');
  assert.equal(defaultRoute(profile({ chat: 'gone' }), 'documents')?.route, 'spark/default');
});

// @req FR-26 INV-02
test('new work starts with its own assistant when that preset is approved', () => {
  const approved = ['general', 'application', 'completeness'];
  assert.equal(assistantPreset('chat', approved), 'general');
  assert.equal(assistantPreset('documents', approved), 'completeness');
  assert.equal(assistantPreset('apps', approved), 'application');
  assert.equal(assistantPreset('documents', approved, 'general'), 'general');
  assert.equal(assistantPreset('documents', ['general'], 'completeness'), 'general');
  assert.equal(assistantPreset('chat', []), '');
});

// @req FR-26 FR-32 INV-02
test('the composer exposes the effective hosted route for ordinary chat and previews only an eligible private route', () => {
  const profile = {
    models: ['hosted-demo', 'local-one', 'local-two'],
    modelRoutes: [
      { route: 'hosted-demo', modelId: 'demo', location: 'hosted' },
      { route: 'local-one', modelId: 'first', location: 'company-private' },
      { route: 'local-two', modelId: 'second', location: 'company-private' },
    ],
    defaultModels: { chat: 'hosted-demo' },
    privateChat: { enabled: true, routes: ['local-one', 'local-two'], maxIdleMinutes: 30 },
  };
  assert.equal(chatRoute(profile, '', false)?.location, 'hosted');
  assert.equal(chatRoute(profile, 'local-two', false)?.route, 'local-two');
  assert.equal(chatRoute(profile, 'hosted-demo', true)?.route, 'local-one');
  assert.equal(chatRoute(profile, 'local-two', true)?.route, 'local-two');
  assert.equal(chatRoute(undefined, '', false), undefined);
});

// @req FR-26
test('a cleanly ended run stream asks for one more read of the run instead of only reconnecting', async () => {
  const abort = new AbortController();
  const refreshes: boolean[] = [];
  const api = {
    async *streamRunEvents() {
      yield { seq: 1, type: 'text_delta' };
    },
  };
  // The delta and the stream's end arrive in one batch: one refresh that re-reads the run as possibly ended.
  await followRun(api, 'run-1', 0, abort.signal, async ended => {
    refreshes.push(ended);
    if (ended) abort.abort();
  });
  assert.deepEqual(refreshes, [true]);
});
