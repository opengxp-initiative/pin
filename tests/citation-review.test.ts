import { test } from 'node:test';
import assert from 'node:assert/strict';
import { citationReview } from '../apps/web/src/citation-review.ts';
import { watermarkMarkdown } from '../apps/server/src/watermark.ts';

const id = '44774665-d735-428b-8aae-429f4df39a45';
const digest = 'a'.repeat(64);
const ref = 'pin-source:' + id + '#sha256=' + digest;
const inspect = (content: string) => citationReview({ content, sourceIds: [id], sourceDigests: [digest] });

// @req M2-2
test('citations cover only their own sentence and bound revision', () => {
  const chunk = ref.replace('#', '#' + 'chunk=' + 'b'.repeat(64) + '&');
  const content = [
    'Unverified. Confirmed [source](' + ref + ').',
    'Überprüft [source](' + chunk + '&page=1&section=SOP%201&ocr=1)',
    '未確認',
    'Conflicting [source](' + ref + ') [other](' + ref.replace(id, 'abc') + ')',
    'Stale ' + ref.replace(digest, '0'.repeat(64)),
    'Malformed ' + ref + '&sha256=' + digest,
    '42',
    '未確認。確認済み [source](' + ref + ')',
    '“Uncited.” Supported [source](' + ref + ')',
  ].join('\r\n');
  assert.deepEqual(inspect(content), { uncited: [1, 3, 5, 6, 7, 8, 9], unbound: [4, 5, 6] });
});

// @req M2-2
test('markdown line numbers include the watermark and a revision recomputes findings', () => {
  const origin = { runId: id, route: 'r', modelId: 'm', provenanceKind: 'p', configDigest: digest };
  const draft = watermarkMarkdown('Check this', origin);
  assert.deepEqual(inspect(draft), { uncited: [draft.split('\n').length], unbound: [] });
  assert.deepEqual(inspect(draft + ' ' + ref), { uncited: [], unbound: [] });
  assert.deepEqual(citationReview({ content: ref, sourceIds: [], sourceDigests: [] }).unbound, [1]);
});
