import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { defaultChatPolicy, defaultRules, type ChatPolicy } from '@pin/privacy';
import { ChatPolicyEditor } from '../apps/web/src/privacy/ChatPolicyEditor.tsx';

// @req FR-40 INV-01
test('only admins with a provisioned detector can select separate screening, with a private chat disclosure', () => {
  const remote: ChatPolicy = { ...defaultChatPolicy(), masking: 'required', detector: 'remote', serviceId: 'west' };
  const render = (admin: boolean, enabled: boolean, chat?: ChatPolicy) =>
    renderToStaticMarkup(
      createElement(ChatPolicyEditor, {
        rules: { ...defaultRules(), chat },
        set: () => {},
        admin,
        available: false,
        services: enabled ? [{ id: 'west', label: 'West lab' }] : [],
      }),
    );
  assert.match(render(true, false), /value="remote" disabled/);
  assert.match(render(false, true), /value="remote" disabled/);
  const selected = render(true, true, remote);
  assert.match(selected, /value="west" selected="">West lab/);
  assert.match(selected, /including private chat/);
  assert.match(selected, /may still contain personal data/);
  assert.match(render(true, false, remote), /Unavailable/);
});
