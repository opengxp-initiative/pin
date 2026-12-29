import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clientRules, defaultRules, screenChat } from '@pin/privacy';
import { maskSelection, prepareChatInput } from '../apps/web/src/privacy/chatInput.ts';

// @req FR-38 INV-14
test('pasted chat text is locally masked on either route, preserving references and literal placeholders', () => {
  const text =
    '  [EMAIL_1] Contact: Anna Weber, anna@example.org\nIch heiße Jörg von Braun. Reply to ANNA@example.org  ';
  for (const route of ['private', 'hosted'] as const) {
    const { result, outgoing } = prepareChatInput(text, defaultRules(), route);
    assert.equal(result?.decision, 'mask');
    assert.equal(outgoing, '[EMAIL_1] Contact: [PERSON_1], [EMAIL_2]\nIch heiße [PERSON_2]. Reply to [EMAIL_2]');
    assert.equal(outgoing, result?.masked);
    assert.equal(prepareChatInput(' Explain this report. ', defaultRules(), route).outgoing, 'Explain this report.');
  }
});

// @req FR-38 INV-14
test('absent rules, blank drafts and unevaluated patterns never yield an outgoing message', () => {
  const rules = defaultRules();
  assert.equal(prepareChatInput('test', undefined, 'hosted').outgoing, undefined);
  assert.equal(prepareChatInput(' ', rules, 'private').outgoing, undefined);
  rules.patterns.push({ id: 'invalid', label: 'custom', kind: 'batch', pattern: '(' });
  assert.equal(prepareChatInput('test', rules, 'private', false).outgoing, undefined);
});

// @req FR-38 INV-14
test('opting out only relaxes warnings and overlapping terms keep the strictest action on both sides', () => {
  const rules = defaultRules();
  rules.terms.push(
    { term: 'Orion', category: 'project', action: 'block' },
    { term: 'Orion red', category: 'project', action: 'warn' },
  );
  rules.policy.strictPrivate = true;
  rules.kindActions.phone = 'mask';
  for (const bundle of [rules, clientRules(rules, 'test')]) {
    for (const route of ['private', 'hosted'] as const) {
      assert.equal(prepareChatInput('Orion red', bundle, route, false).outgoing, undefined);
      assert.equal(prepareChatInput('Orion red', bundle, route).outgoing, undefined);
      assert.equal(prepareChatInput('anna@example.org', bundle, route, false).outgoing, 'anna@example.org');
      assert.equal(prepareChatInput('+49 30 12345678', bundle, route, false).outgoing, '[PHONE_1]');
      const overlap = screenChat('orion@example.org', bundle, route);
      assert.equal(overlap.decision, 'block');
      assert.equal(overlap.masked, '[TERM_1]');
    }
  }
});

// @req FR-38 INV-14
test('credential masks survive opt-out, overlap and rescreening without a restoration map', () => {
  const text =
    'Authorization: Bearer synthetic-value\nOPENAI_API_KEY=synthetic\nPasswort: "a b c"\npassword=demo@example.org';
  const masked = 'Authorization: [SECRET]\nOPENAI_API_KEY=[SECRET]\nPasswort: [SECRET]\npassword=[SECRET]';
  for (const route of ['private', 'hosted'] as const) {
    const draft = prepareChatInput(text, defaultRules(), route, false);
    assert.equal(draft.outgoing, masked);
    assert.doesNotMatch(JSON.stringify(draft), /synthetic|a b c|demo@/);
    assert.equal(screenChat(masked, defaultRules(), route).decision, 'allow');
  }
});

// @req FR-38 INV-14
test('manual redaction works with textarea offsets and leaves other automatic masks intact', () => {
  const draft = '📌 Orion a@example.org';
  const text = maskSelection(draft, 3, 8);
  assert.equal(prepareChatInput(text, defaultRules(), 'private').outgoing, '📌 [REDACTED] [EMAIL_1]');
  assert.equal(maskSelection(draft, 4, 4), draft);
  const padded = '  ' + draft;
  const { result } = prepareChatInput(padded, defaultRules(), 'private');
  assert.equal(maskSelection(padded, 12, 14, result?.findings), '  📌 Orion [REDACTED]');
});
