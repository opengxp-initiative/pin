import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  flatten,
  groupHits,
  highlight,
  moveIndex,
  openSearchHit,
  type SearchHit,
  type SearchNav,
} from '../apps/web/src/search/searchModel.ts';

const hit = (id: string, section: SearchHit['section'], extra: Partial<SearchHit> = {}): SearchHit => ({
  kind: 'run',
  id,
  title: id,
  snippet: '',
  section,
  score: 1,
  ...extra,
});

// @req FR-26
test('hits group by section in fixed order, keeping rank inside a section', () => {
  const groups = groupHits([hit('a1', 'agents'), hit('d1', 'documents'), hit('c1', 'chat'), hit('d2', 'documents')]);
  assert.deepEqual(
    groups.map(g => g.label),
    ['Chats', 'Documents', 'Agents'],
  );
  assert.deepEqual(
    groups.map(g => g.items.map(i => i.hit.id)),
    [['c1'], ['d1', 'd2'], ['a1']],
  );
  // The flat index matches the visual order, so arrow keys walk what the eye sees.
  assert.deepEqual(
    groups.flatMap(g => g.items.map(i => i.index)),
    [0, 1, 2, 3],
  );
  assert.deepEqual(
    flatten(groups).map(h => h.id),
    ['c1', 'd1', 'd2', 'a1'],
  );
  assert.deepEqual(groupHits([]), []);
});

// @req FR-26
test('grouping is stable: the same hits give the same order', () => {
  const hits = [hit('x', 'chat'), hit('y', 'apps'), hit('z', 'chat')];
  assert.deepEqual(groupHits(hits), groupHits([...hits]));
});

// @req FR-26
test('highlight marks word-start matches and keeps all text', () => {
  const segments = highlight('Line clearance procedure', 'clear proc');
  assert.deepEqual(
    segments.filter(s => s.match).map(s => s.text),
    ['clear', 'proc'],
  );
  assert.equal(segments.map(s => s.text).join(''), 'Line clearance procedure');
  assert.deepEqual(highlight('subclearance', 'clear'), [{ text: 'subclearance', match: false }]);
  assert.deepEqual(highlight('', 'x'), []);
  assert.deepEqual(highlight('plain', ''), [{ text: 'plain', match: false }]);
});

// @req FR-26
test('highlight escapes regex characters and never produces markup', () => {
  const hostile = '<img src=x onerror=alert(1)> a.b (c)';
  const segments = highlight(hostile, '(c) a.b <img .* [');
  assert.equal(segments.map(s => s.text).join(''), hostile);
  assert.deepEqual(
    segments.filter(s => s.match).map(s => s.text),
    ['<img', 'a.b', '(c)'],
  );
  // A dot in the query is literal, not "any character".
  assert.deepEqual(highlight('axb', 'a.b'), [{ text: 'axb', match: false }]);
  // Segments are plain strings; rendering them as text is what prevents injection.
  assert.ok(segments.every(s => typeof s.text === 'string' && !('html' in s)));
});

// @req FR-26
test('arrow keys wrap and handle empty lists', () => {
  assert.equal(moveIndex(-1, 1, 3), 0);
  assert.equal(moveIndex(-1, -1, 3), 2);
  assert.equal(moveIndex(2, 1, 3), 0);
  assert.equal(moveIndex(0, -1, 3), 2);
  assert.equal(moveIndex(1, 1, 3), 2);
  assert.equal(moveIndex(0, 1, 0), -1);
});

function recorder() {
  const calls: string[] = [];
  const nav: SearchNav = {
    navigate: id => void calls.push(`navigate:${id}`),
    selectConversation: id => void calls.push(`select:${id}`),
    openRun: id => void calls.push(`run:${id}`),
  };
  return { calls, nav };
}

// @req FR-26
test('openSearchHit navigates to the owning section, conversation and run', async () => {
  const own = recorder();
  await openSearchHit(hit('r1', 'documents', { runId: 'r1', conversationId: 'c1' }), own.nav);
  assert.deepEqual(own.calls, ['navigate:documents', 'select:c1', 'run:r1']);
  const chat = recorder();
  await openSearchHit(hit('c2', 'chat', { kind: 'conversation', conversationId: 'c2' }), chat.nav);
  assert.deepEqual(chat.calls, ['navigate:chat', 'select:c2']);
  const agent = recorder();
  await openSearchHit(hit('ag', 'agents', { kind: 'agent' }), agent.nav);
  assert.deepEqual(agent.calls, ['navigate:agents']);
  const usecase = recorder();
  await openSearchHit(hit('uc', 'admin', { kind: 'usecase' }), usecase.nav);
  assert.deepEqual(usecase.calls, ['navigate:admin/usecases']);
});

// @req FR-26 INV-09
test('an assigned-review hit opens the run in Review, not the owner conversation', async () => {
  const review = recorder();
  await openSearchHit(hit('r9', 'documents', { runId: 'r9', conversationId: 'theirs', review: true }), review.nav);
  assert.deepEqual(review.calls, ['run:r9', 'navigate:review']);
});
