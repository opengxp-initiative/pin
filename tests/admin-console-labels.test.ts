import assert from 'node:assert/strict';
import test from 'node:test';
import { destinationLabel, scopeLabel, statusLabel, toolLabel, withId } from '../apps/web/src/console/labels.ts';
import { mergePolicy, toggled } from '../apps/web/src/console/policy/policyFields.ts';

// @req FR-26
test('plain labels name known ids and pass unknown ids through', () => {
  assert.equal(toolLabel('documents.read'), 'Read documents');
  assert.equal(scopeLabel('runs:read'), 'See runs');
  assert.equal(statusLabel('uncertain'), 'Outcome unknown');
  assert.equal(destinationLabel('fixture'), 'Synthetic application fixture');
  assert.equal(toolLabel('future.tool'), 'future.tool');
  assert.equal(withId(scopeLabel, 'evidence:read'), 'Read evidence (evidence:read)');
  assert.equal(withId(scopeLabel, 'x:y'), 'x:y');
});

// @req FR-26
test('a page saves the latest policy with only its own fields changed', () => {
  const latest = {
    version: 7,
    localOnly: false,
    models: ['a'],
    presets: ['general'],
    tools: ['documents.read'],
    destinations: ['fixture'],
  };
  const merged = mergePolicy(latest, { tools: ['apps.lookup'] });
  assert.equal(merged.version, 7);
  assert.deepEqual(merged.tools, ['apps.lookup']);
  assert.deepEqual(merged.models, ['a']);
  assert.deepEqual(latest.tools, ['documents.read']);
  assert.deepEqual(toggled(['a'], 'b'), ['a', 'b']);
  assert.deepEqual(toggled(['a', 'b'], 'a'), ['b']);
});
