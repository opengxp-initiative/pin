import { checkTapIdentity, tapHeader, type TapReceipt } from './tap-identity.ts';
import { randomUUID } from 'node:crypto';
import type {
  EngineAdmission,
  EngineCallbacks,
  EngineInput,
  EngineResult,
  EngineRunner,
  EngineSettlement,
} from './contracts.ts';
import { admitProfile, admittedTicket, redact, type AdmittedProfile } from './guard.ts';
import { requireContextFits } from './limits.ts';
import {
  CompletionsProvider,
  TestProvider,
  type ChatMessage,
  type ChatProvider,
  type TurnResult,
} from './loop-provider.ts';
import { LoopSession } from './loop-session.ts';
import { LoopTools } from './loop-tools.ts';
import type { TestToolCall } from './test-provider.ts';

const maxModelTurns = 2;

export interface LoopEngineOptions {
  allowTestProvider?: boolean;
  testToolCall?: TestToolCall;
}

/**
 * Pin-owned fallback for the Pi agent loop: OpenAI-compatible streaming completions, Pin broker tools,
 * at most two admitted model turns, the same admission and Trail callbacks, and cancellation.
 */
export class PinLoopEngine implements EngineRunner {
  constructor(private readonly options: LoopEngineOptions = {}) {}

  async run(input: EngineInput, callbacks: EngineCallbacks): Promise<EngineResult> {
    const profile = admitProfile(input, this.options.allowTestProvider);
    const provider =
      input.route.location === 'test'
        ? new TestProvider(this.options.testToolCall)
        : new CompletionsProvider(input.route, profile.baseUrl, input.apiKey, input.fetch);
    return new LoopRun(input, callbacks, profile, provider).execute();
  }
}

class LoopRun {
  private attempts = 0;
  private readonly session: LoopSession;
  private readonly tools: LoopTools;
  private readonly signal: AbortSignal;

  constructor(
    private readonly input: EngineInput,
    private readonly callbacks: EngineCallbacks,
    private readonly profile: AdmittedProfile,
    private readonly provider: ChatProvider,
  ) {
    this.session = LoopSession.from(input);
    this.tools = new LoopTools(input.tools ?? []);
    this.signal = input.signal ?? new AbortController().signal;
  }

  async execute(): Promise<EngineResult> {
    const { messages } = this.session;
    const start = messages.length;
    await this.emit('runtime_session', { engine: 'pin', sessionId: this.session.id, restored: this.session.restored });
    await this.emit('agent_start', { type: 'agent_start' });
    messages.push({ role: 'user', content: this.input.input });
    let turn: TurnResult;
    do {
      await this.emit('turn_start', { type: 'turn_start' });
      turn = await this.admittedTurn();
      await this.applyTurn(turn);
    } while (turn.toolCalls.length);
    this.signal.throwIfAborted();
    await this.emit('agent_end', { type: 'agent_end', messages: messages.slice(start) });
    return {
      output: this.redact(turn.text),
      piSessionId: this.session.id,
      sessionEntries: this.redact(this.session.snapshot()),
      attempts: this.attempts,
    };
  }

  /** Records the assistant turn, runs requested tools in order and appends their results. */
  private async applyTurn(turn: TurnResult) {
    const assistant: ChatMessage = {
      role: 'assistant',
      content: turn.text || null,
      ...(turn.toolCalls.length && { tool_calls: turn.toolCalls }),
    };
    this.session.messages.push(assistant);
    const toolResults = [];
    for (const call of turn.toolCalls) {
      const base = { toolCallId: call.id, toolName: call.function.name };
      await this.emit('tool_execution_start', { type: 'tool_execution_start', ...base, args: call.function.arguments });
      const outcome = await this.tools.execute(call, this.signal);
      const result = { ...base, args: outcome.args, result: outcome.text, isError: outcome.isError };
      await this.emit('tool_execution_end', { type: 'tool_execution_end', ...result });
      this.session.messages.push({ role: 'tool', tool_call_id: call.id, content: outcome.text });
      toolResults.push(result);
    }
    await this.emit('turn_end', { type: 'turn_end', message: assistant, toolResults });
  }

  /** Bound check, reservation, dispatch and settlement for one model call; no reservation, no dispatch. */
  private async admittedTurn(): Promise<TurnResult> {
    if (this.attempts >= maxModelTurns) throw new Error('Maximum of two model turns reached');
    this.signal.throwIfAborted();
    const messages: ChatMessage[] = [{ role: 'system', content: this.profile.systemPrompt }, ...this.session.messages];
    const tools = this.tools.specs();
    const serialized = JSON.stringify({ messages, tools });
    requireContextFits(serialized, this.profile.limits);
    const id = randomUUID();
    const admission = await this.callbacks.onAttempt({
      id,
      runId: this.input.runId,
      model: this.input.model,
      inputTokensBound: Buffer.byteLength(serialized, 'utf8') + 4096,
      outputTokensBound: this.profile.limits.maxOutputTokens,
      turn: this.attempts + 1,
    });
    this.attempts++;
    return this.dispatch(id, admission, messages, tools);
  }

  private async dispatch(id: string, admission: EngineAdmission | void, messages: ChatMessage[], tools?: unknown[]) {
    const receipt: TapReceipt = {};
    let result: TurnResult;
    try {
      const ticket = admittedTicket(admission);
      this.signal.throwIfAborted();
      result = await this.provider.turn({
        ticket,
        messages,
        tools,
        maxOutputTokens: this.profile.limits.maxOutputTokens,
        attempt: this.attempts,
        signal: this.signal,
        onResponse: headers => checkTapIdentity(this.input.route, headers.get(tapHeader), receipt),
        onText: delta => this.emit('text_delta', { delta: this.redact(delta) }),
      });
    } catch (error) {
      await this.settle({ id, ...receipt, outcome: this.signal.aborted ? 'cancelled' : 'uncertain' });
      throw new Error(this.redact(error instanceof Error ? error.message : String(error)));
    }
    await this.settle({ ...this.settlement(id, result), ...receipt });
    return result;
  }

  private settlement(id: string, result: TurnResult): EngineSettlement {
    const usage = result.usage;
    const measured =
      usage && (usage.input + usage.output + usage.cacheRead > 0 || this.input.route.location === 'test');
    if (!measured) return { id, outcome: 'uncertain' };
    const { inputPricePerMillion: input, outputPricePerMillion: output } = this.input.route;
    return {
      id,
      outcome: 'completed',
      usage: { ...usage, cacheWrite: 0 },
      costUsd: (usage.input * input + usage.cacheRead * input * 0.1 + usage.output * output) / 1e6,
    };
  }

  private async settle(settlement: EngineSettlement) {
    try {
      await this.callbacks.onSettlement(settlement);
    } catch {
      throw new Error('Mandatory attempt settlement could not be recorded');
    }
  }

  private emit(type: string, data: unknown) {
    return this.callbacks.onEvent(type, JSON.parse(this.redact(JSON.stringify(data))));
  }

  private redact(value: string) {
    return redact(value, this.input.apiKey);
  }
}
