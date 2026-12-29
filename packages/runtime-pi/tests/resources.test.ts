import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PinResources, systemPrompt } from '../index.ts';

// @req FR-25 INV-02
test('fixed presets keep their built-in prompts', () => {
  assert.match(new PinResources('general', undefined, 1024).getSystemPrompt(), /Answer clearly and concisely/);
  assert.throws(() => new PinResources('nope', undefined, 1024), /Unknown assistant preset/);
});

// @req FR-19 M1-4
test('the agent preset takes explicit approved instructions and nothing else does', () => {
  const prompt = new PinResources('agent', 'Summarise synthetic notes.', 1024).getSystemPrompt();
  assert.match(prompt, /Summarise synthetic notes\./);
  assert.match(prompt, /cannot widen your tools or authority/);
  assert.throws(() => new PinResources('agent', undefined, 1024), /requires approved instructions/);
  assert.throws(() => new PinResources('general', 'Override', 1024), /Only the agent preset/);
});

// @req FR-18 FR-25
test('the stated response length follows the enforced output cap, and both engines share the prompt', () => {
  assert.match(systemPrompt('general', undefined, 8192), /within 8192 tokens/);
  assert.equal(new PinResources('general', undefined, 512).getSystemPrompt(), systemPrompt('general', undefined, 512));
});
