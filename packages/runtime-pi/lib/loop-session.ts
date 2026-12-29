import { randomUUID } from 'node:crypto';
import type { EngineInput } from './contracts.ts';
import type { ChatMessage } from './loop-provider.ts';

const maxSnapshotBytes = 250000;

/**
 * Conversation state of the in-house loop. The system prompt is never stored: it is rebuilt from the
 * currently authorized profile on every run, exactly as the Pi adapter does.
 */
export class LoopSession {
  private constructor(
    readonly id: string,
    readonly messages: ChatMessage[],
    readonly restored: boolean,
  ) {}

  static from(input: EngineInput) {
    if (input.sessionEntries) return LoopSession.restore(input.sessionEntries);
    const history = (input.history ?? []).map(message => ({ role: message.role, content: message.content }));
    return new LoopSession(randomUUID(), history, false);
  }

  snapshot() {
    return JSON.stringify({ engine: 'pin', piSessionId: this.id, messages: this.messages });
  }

  private static restore(raw: string) {
    if (Buffer.byteLength(raw) > maxSnapshotBytes) throw new Error('Saved session exceeds limit');
    const saved = JSON.parse(raw) as { engine?: string; piSessionId?: string; messages?: ChatMessage[] };
    if (saved.engine !== 'pin') throw new Error('Saved session belongs to another runtime engine');
    if (!Array.isArray(saved.messages)) throw new Error('Invalid saved session');
    if (!saved.piSessionId || !/^[a-zA-Z0-9-]{1,80}$/.test(saved.piSessionId))
      throw new Error('Invalid saved session identifier');
    return new LoopSession(saved.piSessionId, saved.messages.map(checkedMessage), true);
  }
}

function checkedMessage(message: ChatMessage): ChatMessage {
  if (!['user', 'assistant', 'tool'].includes(message?.role)) throw new Error('Invalid saved session message');
  if (message.content !== null && typeof message.content !== 'string') throw new Error('Invalid saved session message');
  return {
    role: message.role,
    content: message.content,
    ...(message.tool_calls && { tool_calls: message.tool_calls }),
    ...(message.tool_call_id && { tool_call_id: String(message.tool_call_id) }),
  };
}
