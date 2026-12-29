import { checkTapIdentity, tapHeader, type TapReceipt } from './tap-identity.ts';
import { randomUUID } from 'node:crypto';
import {
  createAssistantMessageEventStream,
  type AssistantMessageEventStream,
  type AssistantMessage,
  type TranscriptContext,
  type Model,
  type SimpleStreamOptions,
  type Usage,
  type JsonObject,
} from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import type { EngineCallbacks, EngineInput, EngineSettlement } from './contracts.ts';
import { requireContextFits, type RunLimits } from './limits.ts';
import { testReplyText } from './test-provider.ts';
import { admittedTicket } from './guard.ts';
import { TICKET_HEADER } from './admission-ticket.ts';

export class AdmittedStream {
  attempts = 0;
  failure?: Error;

  constructor(
    private readonly input: EngineInput,
    private readonly callbacks: EngineCallbacks,
    private readonly limits: RunLimits,
    private readonly testToolCall?: { name: string; args: JsonObject; repeat?: boolean },
  ) {}

  open(model: Model<any>, context: TranscriptContext, options?: SimpleStreamOptions) {
    const output = createAssistantMessageEventStream();
    void this.forward(model, context, options, output);
    return output;
  }

  private async forward(
    model: Model<any>,
    context: TranscriptContext,
    options: SimpleStreamOptions | undefined,
    output: AssistantMessageEventStream,
  ) {
    const id = randomUUID();
    const receipt: TapReceipt = {};
    let admitted = false;
    let settlementAttempted = false;
    try {
      if (this.attempts >= 2) throw new Error('Maximum of two model turns reached');
      options?.signal?.throwIfAborted();
      this.input.signal?.throwIfAborted();
      const serialized = JSON.stringify(context);
      requireContextFits(serialized, this.limits);
      const admission = await this.callbacks.onAttempt({
        id,
        runId: this.input.runId,
        model: this.input.model,
        // UTF-8 bytes never undercount tokens, so the reservation stays a worst case.
        inputTokensBound: Buffer.byteLength(serialized, 'utf8') + 4096,
        outputTokensBound: this.limits.maxOutputTokens,
        turn: this.attempts + 1,
      });
      admitted = true;
      this.attempts++;
      const ticket = admittedTicket(admission);
      options?.signal?.throwIfAborted();
      this.input.signal?.throwIfAborted();
      const upstream =
        this.input.route.location === 'test'
          ? this.testStream(model, context, ticket)
          : openAICompletionsApi().streamSimple(model, context, {
              ...options,
              headers: { ...options?.headers, [TICKET_HEADER]: ticket },
              apiKey: this.input.apiKey || 'pin-local-no-auth',
              maxTokens: this.limits.maxOutputTokens,
              maxRetries: 0,
              timeoutMs: 45000,
              cacheRetention: 'none',
              reasoning: undefined,
              onResponse: async (response, selected) => {
                checkTapIdentity(this.input.route, response.headers[tapHeader], receipt);
                await options?.onResponse?.(response, selected);
              },
              onPayload: payload => this.payload(payload),
            });
      for await (const event of upstream) {
        // Pi converts a rejected header callback to an error event. Keep the refusal on the run too.
        if (receipt.identityIssue) throw Error('Tap configured item ' + receipt.identityIssue);
        if (event.type === 'done' || event.type === 'error') {
          const message = event.type === 'done' ? event.message : event.error;
          const outcome =
            event.type === 'done' ? 'completed' : message.stopReason === 'aborted' ? 'cancelled' : 'uncertain';
          settlementAttempted = true;
          await this.callbacks.onSettlement({ ...this.settlement(id, outcome, message.usage), ...receipt });
        }
        output.push(event);
      }
      output.end(await upstream.result());
    } catch (error) {
      this.failure = error instanceof Error ? error : new Error(String(error));
      if (this.input.apiKey) this.failure = new Error(this.failure.message.replaceAll(this.input.apiKey, '[redacted]'));
      if (admitted && !settlementAttempted) {
        try {
          await this.callbacks.onSettlement({ id, ...receipt, outcome: 'uncertain' });
        } catch {
          this.failure = new Error('Mandatory attempt settlement could not be recorded');
        }
      }
      const message = emptyMessage(model);
      message.stopReason = this.input.signal?.aborted || options?.signal?.aborted ? 'aborted' : 'error';
      message.errorMessage = this.failure.message;
      output.push({ type: 'error', reason: message.stopReason, error: message });
      output.end(message);
    }
  }

  private payload(payload: unknown) {
    if (!payload || typeof payload !== 'object') throw new Error('Invalid provider request payload');
    const request = { ...payload, max_tokens: this.limits.maxOutputTokens } as Record<string, unknown>;
    delete request.max_completion_tokens;
    if (this.input.route.providerProfile === 'deepseek') {
      request.thinking = { type: 'disabled' };
      request.reasoning_effort = 'none';
    }
    return request;
  }

  private settlement(id: string, outcome: EngineSettlement['outcome'], usage: Usage): EngineSettlement {
    const measured = usage.totalTokens > 0 || this.input.route.location === 'test';
    return {
      id,
      outcome: outcome === 'completed' && !measured ? 'uncertain' : outcome,
      ...(measured
        ? {
            usage: {
              input: usage.input,
              output: usage.output,
              cacheRead: usage.cacheRead,
              cacheWrite: usage.cacheWrite,
            },
            costUsd: usage.cost.total,
          }
        : {}),
    };
  }

  /** The synthetic route sends nothing, but still dispatches only with a ticket in hand. */
  private testStream(model: Model<any>, context: TranscriptContext, ticket: string) {
    admittedTicket({ ticket });
    const stream = createAssistantMessageEventStream();
    const message = emptyMessage(model);
    if (this.testToolCall && (this.attempts === 1 || this.testToolCall.repeat)) {
      message.content = [
        {
          type: 'toolCall',
          id: `test-tool-${this.attempts}`,
          name: this.testToolCall.name,
          arguments: this.testToolCall.args,
        },
      ];
      message.stopReason = 'toolUse';
      stream.push({ type: 'start', partial: message });
      stream.push({ type: 'done', reason: 'toolUse', message });
      return stream;
    }
    const last = context.messages.at(-1);
    const text = testReplyText(
      last?.role === 'user'
        ? typeof last.content === 'string'
          ? last.content
          : last.content
              .filter(block => block.type === 'text')
              .map(block => block.text)
              .join('')
        : undefined,
    );
    message.content = [{ type: 'text', text }];
    stream.push({ type: 'start', partial: message });
    stream.push({ type: 'text_delta', contentIndex: 0, delta: text, partial: message });
    stream.push({ type: 'done', reason: 'stop', message });
    return stream;
  }
}

export function emptyMessage(model: Model<any>): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    timestamp: Date.now(),
    stopReason: 'stop',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}
