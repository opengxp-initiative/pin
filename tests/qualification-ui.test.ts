import { test } from 'node:test';
import assert from 'node:assert/strict';
import { annex22Payload, draftFrom } from '../apps/web/src/annex22-draft.ts';
import { annex22Draft, annex22Gaps } from '../apps/server/src/annex22.ts';
import { annex22 } from './qualification-support.ts';

// @req FR-26 FR-08
test('a blank form sends only the sections filled in, and the server lists the rest as missing', () => {
  const payload = annex22Payload(draftFrom());
  assert.deepEqual(Object.keys(payload).sort(), ['acceptanceCriteria', 'gmpCriticality', 'reassessment']);
  assert.ok(annex22Draft.safeParse(payload).success);
  assert.ok(annex22Gaps(payload).includes('missing intended use'));
});

// @req FR-26 FR-08
test('a stored record round-trips through the form unchanged', () => {
  const stored = annex22(['set-1']);
  const payload = annex22Payload(draftFrom(stored));
  assert.deepEqual(payload, stored);
  assert.deepEqual(annex22Gaps(payload), []);
});
