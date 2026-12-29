import { test } from 'node:test';
import assert from 'node:assert/strict';
import { privateChatNotice, privateChatVisible, privateModel } from '../apps/web/src/privateChat.ts';

const info = (enabled: boolean, routes: string[]) => ({ enabled, maxIdleMinutes: 60, routes });

// @req FR-32 INV-09
test('the Private switch shows only when the workspace allows it and the person has a private route', () => {
  assert.equal(privateChatVisible(undefined), false, 'an older server says nothing: no switch');
  assert.equal(privateChatVisible(info(false, ['local'])), false);
  assert.equal(privateChatVisible(info(true, [])), false);
  assert.equal(privateChatVisible(info(true, ['local'])), true);
});

// @req FR-32 INV-02
test('a private turn asks only for a private-eligible route, otherwise lets the server choose', () => {
  const routes = info(true, ['local', 'test']);
  assert.equal(privateModel(routes, 'local'), 'local');
  assert.equal(privateModel(routes, 'deepseek'), undefined, 'a hosted choice is never sent');
  assert.equal(privateModel(routes, ''), undefined);
  assert.equal(privateModel(undefined, 'local'), undefined);
});

// @req FR-32
test('the notice states what is kept, with the workspace idle limit', () => {
  assert.equal(
    privateChatNotice(),
    'Private chat: not kept. Erased when you leave it or after one hour. Your organisation sees only that a private chat ran, with which model and what it cost.',
  );
  assert.match(privateChatNotice(15), /after 15 minutes\./);
});

// @req FR-40 INV-14
test('private chat discloses a separate company detector without promising that it erases data', () => {
  const notice = privateChatNotice(15, true);
  assert.match(notice, /Pin erases.*after 15 minutes/);
  assert.match(notice, /separate company server.*personal data/);
  assert.doesNotMatch(notice, /organisation sees only/);
});
