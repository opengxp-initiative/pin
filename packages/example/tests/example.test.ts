import { test } from 'node:test';
import assert from 'node:assert/strict';
import { slugFor } from '../index.ts';

// Template package: carries no requirement tag and is not part of the traceability matrix.
test('a label becomes a lowercase slug through the entry point', () => {
  assert.equal(slugFor('  Ärztliche Prüfung / Annex 22 '), 'arztliche-prufung-annex-22');
  assert.equal(slugFor('---'), null);
});
