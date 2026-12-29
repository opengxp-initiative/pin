import assert from 'node:assert/strict';
import test from 'node:test';
import { obj } from '@earendil-works/pi-schema';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import {
  CLOCK_SKEW_SECONDS,
  NonceCache,
  TICKET_TTL_SECONDS,
  baseRoute,
  engine,
  engineNames,
  recorder,
  testRoute,
  testTicketKeys,
  verifyTicket,
} from '../testing.ts';

function lookupTool(onExecute: () => void): ToolDefinition {
  return {
    name: 'fixture_lookup',
    label: 'Synthetic lookup',
    description: 'Read a synthetic fixture',
    parameters: obj({}),
    execute: async () => {
      onExecute();
      return { content: [{ type: 'text' as const, text: 'Synthetic fixture found' }], details: {} };
    },
  };
}

// Every runtime case runs against both engines: Pi (default) and the in-house Pin loop.
for (const name of engineNames) {
  // @req INV-07 INV-11
  test(`${name}: test stream executes after admission, preserving session mapping`, async () => {
    const first = recorder();
    const runner = engine(name, { allowTestProvider: true });
    const result = await runner.run(
      { runId: 'test-run', input: 'Synthetic fixture hello', ...testRoute, preset: 'general' },
      first.callbacks,
    );
    assert.match(result.output, /Test provider — no inference/);
    assert.equal(result.attempts, 1);
    assert.ok(first.log.indexOf('admitted') < first.log.indexOf('text_delta'));
    assert.ok(first.log.includes('settled'));
    assert.equal(first.settlements[0].outcome, 'completed');
    const restored = await runner.run(
      {
        runId: 'test-restored',
        input: 'Continue',
        ...testRoute,
        preset: 'general',
        sessionEntries: result.sessionEntries,
      },
      recorder().callbacks,
    );
    assert.equal(restored.piSessionId, result.piSessionId);
    const snapshot = JSON.parse(restored.sessionEntries);
    assert.ok(
      snapshot.messages.some((message: { content: unknown }) =>
        JSON.stringify(message.content).includes('Synthetic fixture hello'),
      ),
    );
  });

  // @req M1-3
  test(`${name}: test route is unavailable without explicit server configuration`, async () => {
    await assert.rejects(
      engine(name).run({ runId: 'denied', input: 'hello', ...testRoute, preset: 'general' }, recorder().callbacks),
      /disabled/,
    );
  });

  // @req M0-4 INV-07 INV-11
  test(`${name}: failed admission prevents generation and settlement`, async () => {
    const hooks = recorder();
    hooks.callbacks.onAttempt = async () => {
      throw new Error('Budget admission denied');
    };
    await assert.rejects(
      engine(name, { allowTestProvider: true }).run(
        { runId: 'denied', input: 'hello', ...testRoute, preset: 'general' },
        hooks.callbacks,
      ),
      /admission denied/,
    );
    assert.ok(!hooks.log.includes('text_delta'));
    assert.ok(!hooks.log.includes('settled'));
  });

  // @req M0-4 INV-07
  test(`${name}: mandatory event failure interrupts the run`, async () => {
    const hooks = recorder();
    hooks.callbacks.onEvent = async type => {
      if (type === 'text_delta') throw new Error('Mandatory event storage failed');
    };
    await assert.rejects(
      engine(name, { allowTestProvider: true }).run(
        { runId: 'record-failure', input: 'hello', ...testRoute, preset: 'general' },
        hooks.callbacks,
      ),
    );
  });

  // @req FR-18 INV-11
  test(`${name}: window overflow is refused before admission; pre-cancelled execution does not dispatch`, async () => {
    const hooks = recorder();
    const runner = engine(name, { allowTestProvider: true });
    const small = { ...baseRoute, contextWindowTokens: 4096 };
    await assert.rejects(
      runner.run(
        { runId: 'oversize', input: 'x'.repeat(25000), model: 'test', route: small, preset: 'general' },
        hooks.callbacks,
      ),
      /exceeds this route's input limit of 3072 tokens.*Nothing was cut or sent/,
    );
    assert.ok(!hooks.log.includes('admitted'));
    await assert.rejects(
      runner.run(
        { runId: 'cancel', input: 'hello', ...testRoute, preset: 'general', signal: AbortSignal.abort() },
        hooks.callbacks,
      ),
    );
    assert.ok(!hooks.log.includes('admitted'));
  });

  // @req INV-11 M1-3
  test(`${name}: each tool cycle requires another reservation and a third model turn is blocked`, async () => {
    const hooks = recorder();
    let executions = 0;
    const tools = [lookupTool(() => executions++)];
    const runner = engine(name, { allowTestProvider: true, testToolCall: { name: 'fixture_lookup', args: {} } });
    const result = await runner.run(
      { runId: 'tool-cycle', input: 'Lookup', ...testRoute, preset: 'application', tools },
      hooks.callbacks,
    );
    assert.equal(result.attempts, 2);
    assert.equal(executions, 1);
    assert.equal(hooks.log.filter(item => item === 'admitted').length, 2);
    assert.equal(hooks.log.filter(item => item === 'settled').length, 2);
    const repeated = recorder();
    await assert.rejects(
      engine(name, {
        allowTestProvider: true,
        testToolCall: { name: 'fixture_lookup', args: {}, repeat: true },
      }).run({ runId: 'tool-limit', input: 'Loop', ...testRoute, preset: 'application', tools }, repeated.callbacks),
      /two model turns/,
    );
    assert.equal(repeated.log.filter(item => item === 'admitted').length, 2);
  });

  // @req INV-11 INV-12 INV-08
  test(`${name}: every dispatched attempt carries a valid ticket bound to its reservation; replay and expiry are detected`, async () => {
    const hooks = recorder();
    const tools = [lookupTool(() => undefined)];
    const runner = engine(name, { allowTestProvider: true, testToolCall: { name: 'fixture_lookup', args: {} } });
    await runner.run(
      { runId: 'ticketed', input: 'Lookup', ...testRoute, preset: 'application', tools },
      hooks.callbacks,
    );
    assert.equal(hooks.tickets.length, 2);
    const nonces = new NonceCache();
    hooks.tickets.forEach((ticket, index) => {
      const fields = verifyTicket(ticket, { keys: testTicketKeys, nonces });
      const attempt = hooks.attempts[index];
      assert.equal(fields.run, 'ticketed');
      assert.equal(fields.attempt, attempt.id);
      assert.equal(fields.reservation, attempt.id);
      assert.equal(fields.turn, index + 1);
      assert.equal(fields.maxTokens, 1024);
      assert.equal(fields.maxBodyBytes, attempt.inputTokensBound);
      assert.equal(fields.revision, baseRoute.revisionId);
    });
    assert.throws(() => verifyTicket(hooks.tickets[0], { keys: testTicketKeys, nonces }), { reason: 'replayed' });
    const late = () => Date.now() + (TICKET_TTL_SECONDS + CLOCK_SKEW_SECONDS + 1) * 1000;
    assert.throws(() => verifyTicket(hooks.tickets[1], { keys: testTicketKeys, nonces: new NonceCache(), now: late }), {
      reason: 'expired',
    });
  });

  // @req INV-11 INV-12
  test(`${name}: an admitted attempt without a ticket is not dispatched and settles as uncertain`, async () => {
    const hooks = recorder();
    const admit = hooks.callbacks.onAttempt;
    hooks.callbacks.onAttempt = async attempt => {
      await admit(attempt);
      return {} as never;
    };
    await assert.rejects(
      engine(name, { allowTestProvider: true }).run(
        { runId: 'unticketed', input: 'hello', ...testRoute, preset: 'general' },
        hooks.callbacks,
      ),
      /no admission ticket/,
    );
    assert.ok(!hooks.log.includes('text_delta'));
    assert.deepEqual(
      hooks.settlements.map(s => s.outcome),
      ['uncertain'],
    );
  });

  // @req M1-4 INV-10
  test(`${name}: model, preset and builtin tool choices cannot inherit ambient capabilities`, async () => {
    const runner = engine(name, { allowTestProvider: true });
    const hosted = {
      ...baseRoute,
      route: 'hosted',
      location: 'hosted' as const,
      credentialRef: 'hosted',
      endpoint: 'https://models.example.test',
    };
    const callbacks = recorder().callbacks;
    await assert.rejects(
      runner.run(
        { runId: 'missing-key', input: 'hello', model: 'hosted', route: hosted, preset: 'general' },
        callbacks,
      ),
      /credential is not configured/,
    );
    await assert.rejects(
      runner.run({ runId: 'mismatch', input: 'hello', model: 'other', route: hosted, preset: 'general' }, callbacks),
      /does not match/,
    );
    await assert.rejects(
      runner.run(
        {
          runId: 'bad-endpoint',
          input: 'hello',
          model: 'test',
          route: { ...baseRoute, endpoint: 'http://user:pw@127.0.0.1/' },
          preset: 'general',
        },
        callbacks,
      ),
      /Invalid configured model endpoint/,
    );
    await assert.rejects(
      runner.run({ runId: 'preset', input: 'hello', ...testRoute, preset: 'ambient-skill' }, callbacks),
      /Unknown assistant preset/,
    );
    await assert.rejects(
      runner.run(
        { runId: 'shell', input: 'hello', ...testRoute, preset: 'general', tools: [{ name: 'bash' } as never] },
        callbacks,
      ),
      /forbidden/,
    );
  });

  // @req FR-18 INV-11
  test(`${name}: the configured output cap is reserved; lower caps apply and higher ones never do`, async () => {
    const route = { ...baseRoute, contextWindowTokens: 1_000_000, maxOutputTokens: 8192 };
    const runner = engine(name, { allowTestProvider: true });
    const input = { runId: 'cap', input: 'hello', model: 'test', route, preset: 'general' };
    await runner.run(input, recorder(8192).callbacks);
    await runner.run({ ...input, maxOutputTokens: 512 }, recorder(512).callbacks);
    await runner.run({ ...input, maxOutputTokens: 99999 }, recorder(8192).callbacks);
  });

  // @req FR-18
  test(`${name}: instructions over the route's instruction limit are refused before admission`, async () => {
    const hooks = recorder();
    const route = { ...baseRoute, maxInstructionTokens: 64 };
    await assert.rejects(
      engine(name, { allowTestProvider: true }).run(
        { runId: 'long', input: 'hi', model: 'test', route, preset: 'agent', instructions: 'Be careful. '.repeat(40) },
        hooks.callbacks,
      ),
      /instruction limit of 64 tokens/,
    );
    assert.ok(!hooks.log.includes('admitted'));
  });
}
