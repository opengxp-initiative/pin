import assert from 'node:assert/strict';
import test from 'node:test';
import { obj, str } from '@earendil-works/pi-schema';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { LoopTools } from '../testing.ts';

function lookupTool(onExecute: (args: unknown) => void): ToolDefinition {
  return {
    name: 'fixture_lookup',
    label: 'Synthetic lookup',
    description: 'Read a synthetic fixture',
    parameters: obj({ recordId: str({ pattern: '^SYN-[0-9]{3}$' }) }),
    execute: async (_id, args) => {
      onExecute(args);
      return { content: [{ type: 'text' as const, text: 'Synthetic fixture found' }], details: {} };
    },
  };
}

const call = (args: string) => ({
  id: 'call-1',
  type: 'function' as const,
  function: { name: 'fixture_lookup', arguments: args },
});

// @req INV-10 M1-4
test('pin loop: an argument the tool schema does not declare is refused, whatever its name', async () => {
  for (const key of ['extra', 'constructor', 'toString', 'hasOwnProperty', '__proto__']) {
    let received: unknown;
    const tools = new LoopTools([lookupTool(args => (received = args))]);
    const outcome = await tools.execute(call(`{"recordId":"SYN-001","${key}":{"polluted":true}}`));
    assert.equal(outcome.isError, true, `${key} reached the tool`);
    assert.match(outcome.text, /is not allowed/);
    assert.equal(received, undefined);
  }
  let received: unknown;
  const tools = new LoopTools([lookupTool(args => (received = args))]);
  assert.equal((await tools.execute(call('{"recordId":"SYN-001"}'))).isError, false);
  assert.deepEqual(received, { recordId: 'SYN-001' });
  assert.match((await tools.execute(call('{}'))).text, /recordId is required/);
});
