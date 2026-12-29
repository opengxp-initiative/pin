// Parity between the Pi adapter and the in-house loop: same output, admissions, settlements and event order.
import assert from 'node:assert/strict';
import test from 'node:test';
import { obj, str } from '@earendil-works/pi-schema';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { EngineInput, RuntimeEngineName } from '../index.ts';
import {
  TICKET_HEADER,
  baseRoute,
  engine,
  eventShape,
  fakeCompletions,
  recorder,
  testRoute,
  type TestToolCall,
} from '../testing.ts';

function lookup(seen: unknown[]): ToolDefinition {
  return {
    name: 'fixture_lookup',
    label: 'Synthetic lookup',
    description: 'Read a synthetic fixture',
    parameters: obj({ recordId: str({ pattern: '^SYN-[0-9]{3}$' }) }),
    execute: async (_id, args) => {
      seen.push(args);
      return { content: [{ type: 'text' as const, text: 'SYN-001 is a synthetic record' }], details: {} };
    },
  };
}

async function both(input: Omit<EngineInput, 'runId'>, options: { testToolCall?: TestToolCall; cap?: number } = {}) {
  const outcomes = [];
  for (const name of ['pi', 'pin'] as RuntimeEngineName[]) {
    const hooks = recorder(options.cap ?? 1024, input.route);
    const result = await engine(name, { allowTestProvider: true, testToolCall: options.testToolCall }).run(
      { ...input, runId: `parity-${name}` },
      hooks.callbacks,
    );
    outcomes.push({ name, result, hooks });
  }
  return outcomes;
}

// @req FR-25
test('parity on the test route: plain chat', async () => {
  const [pi, pin] = await both({ input: 'Synthetic parity check', ...testRoute, preset: 'general' });
  assert.equal(pin.result.output, pi.result.output);
  assert.equal(pin.result.attempts, pi.result.attempts);
  assert.deepEqual(eventShape(pin.hooks.log), eventShape(pi.hooks.log));
  assert.deepEqual(
    pin.hooks.settlements.map(s => s.outcome),
    pi.hooks.settlements.map(s => s.outcome),
  );
});

// @req FR-25
test('parity on the test route: one tool cycle with fixed-schema arguments', async () => {
  const piSeen: unknown[] = [];
  const pinSeen: unknown[] = [];
  const toolCall = { name: 'fixture_lookup', args: { recordId: 'SYN-001' } };
  const outcomes = [];
  for (const [name, seen] of [
    ['pi', piSeen],
    ['pin', pinSeen],
  ] as const) {
    const hooks = recorder();
    const result = await engine(name, { allowTestProvider: true, testToolCall: toolCall }).run(
      { runId: `tool-${name}`, input: 'Look up SYN-001', ...testRoute, preset: 'application', tools: [lookup(seen)] },
      hooks.callbacks,
    );
    outcomes.push({ result, hooks });
  }
  const [pi, pin] = outcomes;
  assert.deepEqual(pinSeen, piSeen);
  assert.equal(pin.result.output, pi.result.output);
  assert.equal(pin.result.attempts, 2);
  assert.deepEqual(eventShape(pin.hooks.log), eventShape(pi.hooks.log));
});

// @req INV-10 FR-25
test('the in-house loop refuses tool arguments outside the fixed schema without executing', async () => {
  const seen: unknown[] = [];
  const hooks = recorder();
  const result = await engine('pin', {
    allowTestProvider: true,
    testToolCall: { name: 'fixture_lookup', args: { recordId: '../etc/passwd' } },
  }).run(
    { runId: 'bad-args', input: 'x', ...testRoute, preset: 'application', tools: [lookup(seen)] },
    hooks.callbacks,
  );
  assert.equal(seen.length, 0);
  const end = hooks.events.find(event => event.type === 'tool_execution_end')!.data as {
    isError: boolean;
    result: string;
  };
  assert.equal(end.isError, true);
  assert.match(end.result, /does not match the required pattern/);
  assert.equal(result.attempts, 2);
});

// @req FR-25 INV-11 INV-12
test('parity over HTTP: streamed text, request cap, usage settlement', async () => {
  const fake = await fakeCompletions([
    { text: 'Synthetic streamed answer.', usage: { prompt_tokens: 50, completion_tokens: 6 } },
  ]);
  try {
    const route = { ...baseRoute, route: 'private', location: 'company-private' as const, endpoint: fake.endpoint };
    const capped = { ...route, maxOutputTokens: 2048 };
    const [pi, pin] = await both(
      { input: 'Synthetic question', model: 'private', route: capped, preset: 'general' },
      { cap: 2048 },
    );
    assert.equal(pi.result.output, 'Synthetic streamed answer.');
    assert.equal(pin.result.output, pi.result.output);
    // Invariant 11: the provider is asked for no more output than the reservation priced.
    assert.deepEqual(
      fake.requests.map(request => request.max_tokens),
      [2048, 2048],
    );
    // Both engines present a valid admission ticket that admits exactly the request they sent.
    assert.deepEqual(fake.ticketVerdicts, ['ok', 'ok']);
    for (const { hooks } of [pi, pin]) {
      assert.equal(hooks.settlements[0].outcome, 'completed');
      assert.equal(hooks.settlements[0].usage!.output, 6);
    }
    assert.deepEqual(
      pin.hooks.log.filter(type => type === 'text_delta').length > 0,
      pi.hooks.log.filter(type => type === 'text_delta').length > 0,
    );
  } finally {
    await fake.close();
  }
});

// @req FR-25
test('parity over HTTP: fragmented tool call, then answer', async () => {
  const fake = await fakeCompletions([
    { toolCall: { id: 'call-1', name: 'fixture_lookup', args: '{"recordId":"SYN-002"}' } },
    { text: 'Found it.' },
  ]);
  try {
    const route = { ...baseRoute, route: 'private', location: 'company-private' as const, endpoint: fake.endpoint };
    const seen: unknown[] = [];
    const tools = [lookup(seen)];
    const [pi, pin] = await both({ input: 'Look up SYN-002', model: 'private', route, preset: 'application', tools });
    assert.deepEqual(seen, [{ recordId: 'SYN-002' }, { recordId: 'SYN-002' }]);
    assert.deepEqual(fake.ticketVerdicts, ['ok', 'ok', 'ok', 'ok']);
    assert.equal(pin.result.output, pi.result.output);
    assert.equal(pin.result.attempts, pi.result.attempts);
    const toolMessage = (request: Record<string, any>) => request.messages.find((m: any) => m.role === 'tool');
    assert.equal(toolMessage(fake.requests[3]).content, toolMessage(fake.requests[1]).content);
  } finally {
    await fake.close();
  }
});

// @req INV-11 M1-5 FR-25
test('parity over HTTP: a provider error is not retried and settles as uncertain', async () => {
  const fake = await fakeCompletions([{ status: 500 }]);
  try {
    const route = { ...baseRoute, route: 'private', location: 'company-private' as const, endpoint: fake.endpoint };
    for (const name of ['pi', 'pin'] as RuntimeEngineName[]) {
      const hooks = recorder(1024, route);
      const before = fake.requests.length;
      await assert.rejects(
        engine(name).run(
          { runId: `fail-${name}`, input: 'Synthetic', model: 'private', route, preset: 'general' },
          hooks.callbacks,
        ),
      );
      assert.equal(fake.requests.length - before, 1, `${name} sent exactly one request`);
      assert.deepEqual(
        hooks.settlements.map(s => s.outcome),
        ['uncertain'],
      );
    }
    assert.deepEqual(fake.ticketVerdicts, ['ok', 'ok']);
  } finally {
    await fake.close();
  }
});

// @req INV-11 INV-12 FR-25
test('over HTTP a replayed ticket, a missing ticket and a raised max_tokens are each detected by the receiver', async () => {
  const fake = await fakeCompletions([{ text: 'Synthetic answer.' }]);
  try {
    const route = { ...baseRoute, route: 'private', location: 'company-private' as const, endpoint: fake.endpoint };
    const hooks = recorder(1024, route);
    await engine('pin').run(
      { runId: 'replay', input: 'Synthetic', model: 'private', route, preset: 'general' },
      hooks.callbacks,
    );
    const sent = JSON.stringify(fake.requests[0]);
    const post = (headers: Record<string, string>, body = sent) =>
      fetch(`${fake.endpoint}/chat/completions`, { method: 'POST', headers, body }).then(r => r.text());
    await post({ [TICKET_HEADER]: hooks.tickets[0] });
    await post({});
    const fresh = recorder(1024, route);
    await engine('pin').run(
      { runId: 'raised', input: 'Synthetic', model: 'private', route, preset: 'general' },
      fresh.callbacks,
    );
    const raised = JSON.stringify({ ...fake.requests[0], max_tokens: 4096 });
    // The engine already used the second ticket; a fresh one shows the cap check, not the replay check.
    const third = recorder(1024, route);
    await third.callbacks.onAttempt({ ...fresh.attempts[0], id: 'raised-2' });
    await post({ [TICKET_HEADER]: third.tickets[0] }, raised);
    assert.deepEqual(fake.ticketVerdicts, ['ok', 'replayed', 'missing', 'ok', 'max-tokens-exceeded']);
  } finally {
    await fake.close();
  }
});

// @req M1-3 FR-37 INV-12
test('both engines bind the Tap response before releasing any text and settle every refusal', async t => {
  const id = 'sha256:' + '1'.repeat(64);
  const mismatch = 'sha256:' + '2'.repeat(64);
  for (const [reported, issue] of [
    [id, undefined],
    [undefined, 'missing'],
    [mismatch, 'mismatch'],
    ['unexpected', 'malformed'],
  ] as const) {
    const fake = await fakeCompletions([{ text: 'Synthetic response.', configuredItemId: reported }]);
    t.after(() => fake.close());
    for (const name of ['pi', 'pin'] as const) {
      const route = {
        ...baseRoute,
        route: 'private',
        location: 'company-private' as const,
        endpoint: fake.endpoint,
        configuredItemId: id,
      };
      const hooks = recorder(1024, route);
      const run = engine(name, {}).run(
        { input: 'Synthetic', model: route.route, route, runId: 'tap-' + name, preset: 'general' },
        hooks.callbacks,
      );
      if (issue) {
        await assert.rejects(run, /Tap configured item/);
        assert(!hooks.events.some(e => e.type === 'text_delta'));
      } else assert.equal((await run).output, 'Synthetic response.');
      assert.equal(hooks.settlements.length, 1);
      const [settled] = hooks.settlements;
      assert.equal(settled.id, hooks.attempts[0].id);
      assert.equal(settled.identityIssue, issue);
      assert.equal(settled.configuredItemId, issue === 'malformed' ? undefined : reported);
      assert.equal(settled.outcome, issue ? 'uncertain' : 'completed');
    }
  }
});
