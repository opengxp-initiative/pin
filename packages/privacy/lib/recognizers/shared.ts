import type { Action, Confidence, Finding, Kind, Rules } from '../types.ts';

/** Action for a built-in kind: the workspace override, else `warn`. */
export const actionFor = (rules: Rules, kind: Kind): Action => rules.kindActions[kind] ?? 'warn';

export interface Hit {
  start: number;
  end: number;
}

/** Runs a global regex and turns accepted matches into findings. `accept` may veto or trim a match. */
export function scan(
  text: string,
  pattern: RegExp,
  rules: Rules,
  spec: {
    kind: Kind;
    label: string;
    confidence: Confidence;
    accept?: (raw: string, m: RegExpMatchArray) => Hit | null;
  },
): Finding[] {
  const action = actionFor(rules, spec.kind);
  if (action === 'allow') return [];
  const found: Finding[] = [];
  for (const m of text.matchAll(pattern)) {
    const hit = spec.accept ? spec.accept(m[0], m) : { start: 0, end: m[0].length };
    if (!hit) continue;
    const start = m.index + hit.start;
    found.push({
      kind: spec.kind,
      start,
      end: m.index + hit.end,
      confidence: spec.confidence,
      action,
      label: spec.label,
    });
  }
  return found;
}
