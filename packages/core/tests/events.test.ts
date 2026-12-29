import { test } from 'node:test';
import assert from 'node:assert/strict';
import { eventCatalog, eventIssues, eventLabel, eventTypesWhere, type EventSpec } from '../events.ts';

const specs = Object.entries(eventCatalog) as [string, EventSpec][];

// @req INV-07
test('every catalogued event type has a plain label and a well-formed name', () => {
  for (const [type, spec] of specs) {
    assert.match(type, /^[a-z][a-z0-9_]*([.-][a-z0-9_]+)*$/, type);
    assert.ok(spec.label.length > 3 && !spec.label.endsWith('.'), type);
  }
  assert.equal(eventLabel('policy.updated'), 'Changed the workspace policy');
  assert.equal(eventLabel('an.engine-event'), 'an.engine-event');
});

// @req INV-07
test('every decision on a model route or agent is a registry change of the periodic audit trail review', () => {
  const registry = eventTypesWhere(spec => spec.review === 'policyRegistry');
  for (const type of [
    'model.proposed',
    'model.approved',
    'model.rejected',
    'model.revoked',
    'agent.proposed',
    'agent.approved',
    'agent.rejected',
    'agent.retired',
    'agent.withdrawn',
    'usecase.approved',
    'usecase.rejected',
  ])
    assert.ok(registry.includes(type as never), type);
});

// @req INV-07
test('the review sections are disjoint, and engine events are never reviewed or shown as administration', () => {
  const seen = new Set<string>();
  for (const [type, spec] of specs) {
    if (spec.engine) assert.ok(!spec.review && !spec.activity && !spec.reason, type);
    if (spec.review) (assert.ok(!seen.has(type), type), seen.add(type));
  }
  assert.deepEqual(eventTypesWhere(spec => spec.review === 'uncertainOutcome').sort(), [
    'budget.uncertain',
    'command.uncertain',
    'run.interrupted',
  ]);
});

// @req INV-07
test('a change that always carries a reason is refused without one; other events need none', () => {
  assert.deepEqual(eventIssues('workspace.created', { id: 'beta', reason: 'Second site' }), []);
  assert.deepEqual(eventIssues('workspace.created', { id: 'beta' }), ['reason: a non-empty reason is required']);
  assert.deepEqual(eventIssues('policy.updated', { reason: '  ' }), ['reason: a non-empty reason is required']);
  assert.deepEqual(eventIssues('run.started', {}), []);
  assert.deepEqual(eventIssues('an.engine-event', null), []);
});
