import type { ResolvedModelRoute } from '@pin/core';
import type { ToolCall } from './loop-tools.ts';
import { testReplyText, wantsTestTool, type TestToolCall } from './test-provider.ts';
import { TICKET_HEADER } from './admission-ticket.ts';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

export interface TurnRequest {
  /** Signed admission ticket for this attempt; sent as a header, never in the body. */
  ticket: string;
  messages: ChatMessage[];
  tools?: unknown[];
  maxOutputTokens: number;
  attempt: number;
  signal: AbortSignal;
  onResponse?(headers: Headers): void;
  onText(delta: string): Promise<void>;
}

export interface TurnResult {
  text: string;
  toolCalls: ToolCall[];
  finishReason: string;
  /** Absent when the provider reported no usage: the attempt cannot settle as measured. */
  usage?: { input: number; output: number; cacheRead: number };
}

export interface ChatProvider {
  turn(request: TurnRequest): Promise<TurnResult>;
}

const timeoutMs = 45000;

/** One OpenAI-compatible streaming chat completion per turn; no retries, no redirects. */
export class CompletionsProvider implements ChatProvider {
  constructor(
    private readonly route: ResolvedModelRoute,
    private readonly baseUrl: string,
    private readonly apiKey?: string,
    private readonly send: typeof fetch = (input, init) => fetch(input, init),
  ) {}

  async turn(request: TurnRequest): Promise<TurnResult> {
    const response = await this.send(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [TICKET_HEADER]: request.ticket,
        ...(this.apiKey && { authorization: `Bearer ${this.apiKey}` }),
      },
      body: JSON.stringify(this.body(request)),
      redirect: 'error',
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(timeoutMs)]),
    });
    try {
      request.onResponse?.(response.headers);
    } catch (error) {
      await response.body?.cancel().catch(() => {});
      throw error;
    }
    if (!response.ok || !response.body)
      throw new Error(`Provider returned HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
    return new StreamAccumulator().read(response.body, request.onText);
  }

  private body(request: TurnRequest) {
    return {
      model: this.route.modelId,
      messages: request.messages,
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: request.maxOutputTokens,
      ...(request.tools && { tools: request.tools }),
      ...(this.route.providerProfile === 'deepseek' && {
        thinking: { type: 'disabled' },
        reasoning_effort: 'none',
      }),
    };
  }
}

/** Synthetic `test` route: never contacts the endpoint; replies exactly as the Pi engine's test stream. */
export class TestProvider implements ChatProvider {
  constructor(private readonly toolCall?: TestToolCall) {}

  async turn(request: TurnRequest): Promise<TurnResult> {
    request.signal.throwIfAborted();
    if (!request.ticket) throw new Error('Dispatch refused: the attempt carries no admission ticket');
    const usage = { input: 0, output: 0, cacheRead: 0 };
    if (wantsTestTool(this.toolCall, request.attempt)) {
      const call: ToolCall = {
        id: `test-tool-${request.attempt}`,
        type: 'function',
        function: { name: this.toolCall.name, arguments: JSON.stringify(this.toolCall.args) },
      };
      return { text: '', toolCalls: [call], finishReason: 'tool_calls', usage };
    }
    const last = request.messages.at(-1);
    const text = testReplyText(last?.role === 'user' ? (last.content ?? '') : undefined);
    await request.onText(text);
    return { text, toolCalls: [], finishReason: 'stop', usage };
  }
}

/** Server-sent chat completion chunks folded into one turn. */
class StreamAccumulator {
  private text = '';
  private calls: ToolCall[] = [];
  private finishReason = 'unknown';
  private usage?: TurnResult['usage'];

  async read(body: ReadableStream<Uint8Array>, onText: (delta: string) => Promise<void>): Promise<TurnResult> {
    const decoder = new TextDecoder();
    let buffered = '';
    for await (const bytes of body) {
      buffered += decoder.decode(bytes, { stream: true });
      const lines = buffered.split('\n');
      buffered = lines.pop() ?? '';
      for (const line of lines) await this.line(line.trim(), onText);
    }
    await this.line(buffered.trim(), onText);
    return { text: this.text, toolCalls: this.calls, finishReason: this.finishReason, usage: this.usage };
  }

  private async line(line: string, onText: (delta: string) => Promise<void>) {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') return;
    const chunk = JSON.parse(data);
    if (chunk.error) throw new Error(`Provider stream error: ${JSON.stringify(chunk.error).slice(0, 300)}`);
    if (chunk.usage) this.usage = usageOf(chunk.usage);
    const choice = chunk.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) this.finishReason = choice.finish_reason;
    const delta = choice.delta ?? {};
    if (typeof delta.content === 'string' && delta.content) {
      this.text += delta.content;
      await onText(delta.content);
    }
    for (const part of delta.tool_calls ?? []) this.toolDelta(part);
  }

  // Tool call names and arguments arrive in fragments keyed by index.
  private toolDelta(part: { index?: number; id?: string; function?: { name?: string; arguments?: string } }) {
    const index = part.index ?? 0;
    const call = (this.calls[index] ??= { id: '', type: 'function', function: { name: '', arguments: '' } });
    if (part.id) call.id = part.id;
    if (part.function?.name) call.function.name += part.function.name;
    if (part.function?.arguments) call.function.arguments += part.function.arguments;
  }
}

function usageOf(raw: Record<string, any>) {
  const prompt = Number(raw.prompt_tokens ?? 0);
  const cached = Number(raw.prompt_tokens_details?.cached_tokens ?? raw.prompt_cache_hit_tokens ?? 0);
  return { input: prompt - cached, output: Number(raw.completion_tokens ?? 0), cacheRead: cached };
}
