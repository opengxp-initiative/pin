/** The synthetic `test` route's reply; both engines produce exactly this text, so parity is checkable. */
export function testReplyText(lastUserText?: string) {
  return `[Test provider — no inference] ${(lastUserText ?? 'Fixture result received.').slice(0, 600)}`;
}

export interface TestToolCall {
  name: string;
  args: Record<string, unknown>;
  repeat?: boolean;
}

/** The test route requests the configured tool on the first turn, or on every turn with `repeat`. */
export function wantsTestTool(call: TestToolCall | undefined, attempt: number): call is TestToolCall {
  return Boolean(call && (attempt === 1 || call.repeat));
}
