import { screenChat, type Context, type Finding, type Rules, type ScreenResult, type ModelSpan } from '@pin/privacy';

// Only this value may be submitted. A missing ruleset or a failed check has no sendable fallback.
export function prepareChatInput(
  text: string,
  rules: Rules | undefined,
  location: Context['location'],
  autoMask = true,
  spans?: ModelSpan[],
) {
  const prompt = text.trim();
  if (!rules || !prompt) return {};
  if (rules.chat?.detector === 'mac' && !spans) return {};
  const result = screenChat(prompt, rules, location, rules.chat?.detector === 'mac' ? spans : []);
  if (result.findings.some(f => f.unevaluated)) return { result: enforce(result, 'block') };
  if (result.decision === 'block') return { result };
  if (result.decision === 'mask' || (rules.chat?.masking !== 'policy' && autoMask && result.decision === 'warn'))
    return { result: enforce(result, 'mask'), outgoing: result.masked };
  return { result, outgoing: prompt };
}

function enforce(result: ScreenResult, decision: 'mask' | 'block'): ScreenResult {
  return { ...result, decision, findings: result.findings.map(f => ({ ...f, action: decision })) };
}

export function maskSelection(text: string, start: number, end: number, findings: Finding[] = []) {
  if (start < 0 || start >= end || end > text.length) return text;
  // Don't break a recognised identifier into fragments the next pass might miss.
  const offset = text.length - text.trimStart().length;
  for (const f of findings) {
    if (f.unevaluated || f.end + offset <= start || f.start + offset >= end) continue;
    start = Math.min(start, f.start + offset);
    end = Math.max(end, f.end + offset);
  }
  return text.slice(0, start) + '[REDACTED]' + text.slice(end);
}
