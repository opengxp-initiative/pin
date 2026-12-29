import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanPrompt,
  defaultQuickMode,
  fieldHeight,
  handoff,
  maxPrompt,
  nextMode,
  openConversation,
  parseNavigation,
  quickKey,
  storedQuickMode,
  submitKey,
} from '../apps/web/src/quick/handoff.ts';
import { boolFromStorage, hasChoices, panes, resetChoices, withChoice } from '../apps/web/src/settings/preferences.ts';

// @req FR-26
test('chat is the default mode and an unknown stored mode falls back to it', () => {
  assert.equal(defaultQuickMode, 'chat');
  assert.equal(storedQuickMode(null), 'chat');
  assert.equal(storedQuickMode('admin'), 'chat');
  assert.equal(storedQuickMode('agents'), 'agents');
});

// @req FR-26
test('Tab cycles modes and wraps in both directions', () => {
  assert.equal(nextMode('chat'), 'documents');
  assert.equal(nextMode('agents'), 'chat');
  assert.equal(nextMode('chat', true), 'agents');
  assert.deepEqual(quickKey({ key: 'Tab' }), { action: 'cycle', backwards: false });
  assert.deepEqual(quickKey({ key: 'Tab', shiftKey: true }), { action: 'cycle', backwards: true });
  assert.equal(quickKey({ key: 'Tab', metaKey: true }), undefined);
});

// @req FR-26
test('⌘1–⌘4 pick a mode, nothing else does', () => {
  assert.deepEqual(quickKey({ key: '3', metaKey: true }), { action: 'mode', mode: 'apps' });
  assert.deepEqual(quickKey({ key: '1', metaKey: true }), { action: 'mode', mode: 'chat' });
  assert.equal(quickKey({ key: '5', metaKey: true }), undefined);
  assert.equal(quickKey({ key: '0', metaKey: true }), undefined);
  assert.equal(quickKey({ key: '2' }), undefined);
  assert.equal(quickKey({ key: '2', metaKey: true, altKey: true }), undefined);
});

// @req FR-26
test('Escape closes, ⌘↩ opens in Pin, Enter submits and Shift+Enter does not', () => {
  assert.deepEqual(quickKey({ key: 'Escape' }), { action: 'close' });
  assert.deepEqual(quickKey({ key: 'Enter', metaKey: true }), { action: 'open' });
  assert.equal(submitKey({ key: 'Enter' }), true);
  assert.equal(submitKey({ key: 'Enter', shiftKey: true }), false);
  assert.equal(submitKey({ key: 'Enter', isComposing: true }), false);
  assert.equal(submitKey({ key: 'Enter', metaKey: true }), false);
});

// @req FR-26
test('hand-off carries the trimmed prompt to the chosen section only', () => {
  assert.deepEqual(handoff('documents', '  Summarize the policy  '), {
    section: 'documents',
    prompt: 'Summarize the policy',
  });
  assert.deepEqual(handoff('agents', '   '), { section: 'agents' });
  assert.equal(cleanPrompt('x'.repeat(maxPrompt + 50)).length, maxPrompt);
  assert.deepEqual(openConversation('c-1'), { section: 'chat', conversationId: 'c-1' });
});

// @req FR-26 INV-10
test('events are untrusted: only the typed contract gets through', () => {
  assert.deepEqual(parseNavigation({ section: 'apps', prompt: 'p', extra: 1 }), { section: 'apps', prompt: 'p' });
  assert.deepEqual(parseNavigation({ section: 'chat', conversationId: 'abc-123' }), {
    section: 'chat',
    conversationId: 'abc-123',
  });
  assert.deepEqual(parseNavigation({ section: 'chat', conversationId: '../x', prompt: '' }), { section: 'chat' });
  assert.equal(parseNavigation({ section: 'admin' }), undefined);
  assert.equal(parseNavigation('chat'), undefined);
  assert.equal(parseNavigation(null), undefined);
});

// @req FR-26
test('the field grows to four lines and then scrolls', () => {
  assert.equal(fieldHeight(10, 28), 28);
  assert.equal(fieldHeight(56, 28), 56);
  assert.equal(fieldHeight(400, 28), 112);
});

// @req FR-26
test('settings preferences: defaults, per-section choice and reset', () => {
  assert.equal(boolFromStorage(null, true), true);
  assert.equal(boolFromStorage('off', true), false);
  assert.equal(boolFromStorage('garbage', false), false);
  assert.deepEqual(
    panes.map(pane => pane.id),
    ['general', 'account', 'notifications', 'models', 'privacy', 'about'],
  );
  const chosen = withChoice({}, 'chat', 'spark/default');
  assert.deepEqual(chosen, { chat: 'spark/default' });
  assert.equal(hasChoices(chosen), true);
  assert.deepEqual(withChoice(chosen, 'chat', ''), {});
  assert.equal(hasChoices(resetChoices()), false);
  assert.deepEqual(chosen, { chat: 'spark/default' });
});
