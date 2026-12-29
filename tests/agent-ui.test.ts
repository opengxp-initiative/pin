import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  INSTRUCTIONS_MAX,
  allowedTools,
  blankDraft,
  canRevise,
  canSubmit,
  canWithdraw,
  draftFromEntry,
  draftPayload,
  draftStatus,
  firstLine,
  mayPropose,
  myDrafts,
  validateDraft,
  type Draft,
} from '../apps/web/src/agents/draft.ts';

const valid: Draft = {
  ...blankDraft,
  name: 'Summariser',
  description: 'Summarises synthetic text',
  instructions: 'Answer only with short synthetic summaries.',
  reason: 'Team needs it',
  password: 'secret',
};

// @req FR-26 FR-19
test('draft status wording follows the server status; superseded versions are not drafts', () => {
  assert.equal(draftStatus('proposed')?.label, 'Waiting for approval');
  assert.equal(draftStatus('rejected')?.label, 'Changes requested');
  assert.equal(draftStatus('approved')?.label, 'Approved');
  assert.equal(draftStatus('withdrawn')?.label, 'Withdrawn');
  assert.equal(draftStatus('retired')?.key, 'retired');
  assert.equal(draftStatus('superseded'), undefined);
  assert.equal(draftStatus('anything-else'), undefined);
});

// @req FR-26 FR-19
test('revise and withdraw are offered only where the server allows them', () => {
  assert.deepEqual(['proposed', 'rejected', 'approved', 'withdrawn'].map(canRevise), [true, true, false, false]);
  assert.deepEqual(['proposed', 'rejected', 'approved', 'withdrawn'].map(canWithdraw), [true, false, false, false]);
});

// @req FR-26
test('my drafts keep the newest own version per agent and hide replaced ones', () => {
  const entry = (id: string, version: number, status: string, proposedBy = 'me') => ({
    id,
    version,
    status,
    proposedBy,
  });
  const drafts = myDrafts(
    [
      entry('a', 1, 'rejected'),
      entry('a', 2, 'proposed'),
      entry('b', 1, 'superseded'),
      entry('c', 1, 'proposed', 'someone-else'),
      entry('d', 1, 'withdrawn'),
    ],
    'me',
  );
  assert.deepEqual(
    drafts.map(d => [d.id, d.version]),
    [
      ['a', 2],
      ['d', 1],
    ],
  );
  assert.deepEqual(myDrafts([entry('a', 1, 'proposed')], undefined), []);
});

// @req FR-26
test('sheet validation mirrors the server limits and reports one message per field', () => {
  assert.deepEqual(validateDraft(valid), {});
  assert.ok(canSubmit(valid));
  assert.deepEqual(Object.keys(validateDraft(blankDraft)).sort(), [
    'description',
    'instructions',
    'name',
    'password',
    'reason',
  ]);
  assert.ok(validateDraft({ ...valid, name: 'ab' }).name);
  assert.ok(validateDraft({ ...valid, name: '  a  ' }).name, 'whitespace does not count');
  assert.ok(validateDraft({ ...valid, instructions: 'short' }).instructions);
  assert.equal(validateDraft({ ...valid, instructions: 'x'.repeat(INSTRUCTIONS_MAX) }).instructions, undefined);
  assert.match(validateDraft({ ...valid, instructions: 'x'.repeat(INSTRUCTIONS_MAX + 1) }).instructions!, /64000/);
  assert.ok(!canSubmit({ ...valid, password: '' }));
  assert.ok(!canSubmit({ ...valid, reason: ' ' }));
});

// @req FR-26 FR-19
test('tools are limited to the mode and the workspace policy', () => {
  const policy = ['documents.read', 'apps.write'];
  assert.deepEqual(allowedTools('chat', policy), []);
  assert.deepEqual(allowedTools('documents', policy), ['documents.read']);
  assert.deepEqual(allowedTools('documents', ['apps.write']), []);
});

// @req FR-26
test('the payload drops tools that are not allowed and maps Auto to a null model', () => {
  const body = draftPayload(
    { ...valid, mode: 'documents', tools: ['documents.read', 'apps.write'], name: ' Summariser ' },
    ['documents.read', 'apps.write'],
  );
  assert.deepEqual(body.tools, ['documents.read']);
  assert.equal(body.model, null);
  assert.equal(body.name, 'Summariser');
  assert.equal(draftPayload({ ...valid, mode: 'chat', tools: ['documents.read'] }, ['documents.read']).tools.length, 0);
  assert.equal(draftPayload({ ...valid, model: 'local' }, []).model, 'local');
});

// @req FR-26 M2-5
test('revising prefills content but never the reason or password', () => {
  const draft = draftFromEntry({
    ...valid,
    mode: 'documents',
    tools: ['documents.read'],
    model: null,
    memory: 'conversation',
  });
  assert.equal(draft.name, 'Summariser');
  assert.equal(draft.model, '');
  assert.equal(draft.reason, '');
  assert.equal(draft.password, '');
  assert.equal(draftFromEntry({ ...valid, mode: 'chat', tools: [], model: 'local', memory: 'none' }).model, 'local');
});

// @req FR-26
test('who may propose and how a run row is summarised', () => {
  assert.ok(mayPropose({ scopes: ['runs:read', 'agents:propose'] }));
  assert.ok(!mayPropose({ scopes: ['runs:read'] }));
  assert.ok(!mayPropose(undefined));
  assert.equal(firstLine('  First line\nsecond'), 'First line');
  assert.equal(firstLine(undefined), '');
});
