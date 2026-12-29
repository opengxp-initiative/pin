import type { Finding, PatternRule, Recognizer } from '../types.ts';
import { SafeRegex, UnsafePatternError } from '../safe-regex.ts';
import { actionFor } from './shared.ts';

// Built-in context patterns; the sensitive id is capture group 1. Subject id schemes are study-specific,
// so admins add their own through `rules.patterns`. Built-ins are reviewed code and use lookaround, so they
// run on RegExp; admin patterns run on RE2 (see safe-regex.ts). Each whitespace gap is followed by something that is
// not whitespace and the digit lookahead is bounded by the id length: two adjacent `\\s*` (or three) made a keyword
// followed by a long run of spaces quadratic (cubic), and this runs on every prompt before dispatch.
const builtin: PatternRule[] = [
  {
    id: 'subject-context',
    label: 'subject or patient ID',
    kind: 'subject-id',
    pattern:
      '(?<![\\p{L}])(?:patient|subject|proband(?:in)?|pat\\.?)\\s*(?:id|no\\.?|nr\\.?|number|nummer)\\s*(?:[:#]\\s*)?((?=[A-Z0-9-]{0,15}\\d)[A-Z0-9][A-Z0-9-]{2,15})(?![\\p{L}\\p{N}-])',
  },
  {
    id: 'batch-context',
    label: 'batch or lot number',
    kind: 'batch',
    pattern:
      '(?<![\\p{L}])(?:batch|lot|charge|chargen-?nr\\.?|ch\\.-b\\.)\\s*(?:(?:no\\.?|nr\\.?|number|nummer|#)\\s*)?(?:[:#]\\s*)?((?=[A-Z0-9-]{0,14}\\d)[A-Z0-9][A-Z0-9-]{3,14})(?![\\p{L}\\p{N}-])',
  },
];

const builtinRegex = builtin.map(rule => ({ rule, re: new RegExp(rule.pattern, 'giud') }));
// Kept from before RE2, which already bounds matching time: a cheap readability rule the admin UI documents.
const nestedQuantifier = /\((?:[^()\\]|\\.)*[+*}]\)[+*{]/;
const maxTotalSize = 1000;
const compiled = new Map<string, SafeRegex | UnsafePatternError>();

/** Compiles an admin pattern once, with RE2. Returns the refusal when it cannot run; saving surfaces it. */
export function compilePattern(source: string): SafeRegex | UnsafePatternError {
  const cached = compiled.get(source);
  if (cached) return cached;
  let result: SafeRegex | UnsafePatternError;
  try {
    result = SafeRegex.compile(source, { ignoreCase: true });
  } catch (error) {
    if (!(error instanceof UnsafePatternError)) throw error;
    result = error;
  }
  if (compiled.size > 500) compiled.clear();
  compiled.set(source, result);
  return result;
}

/** Why an admin pattern is refused, or null. */
export function patternProblem(source: string): string | null {
  if (source.length === 0 || source.length > 200) return 'Pattern must be 1-200 characters';
  if (nestedQuantifier.test(source)) return 'Nested quantifiers are not allowed';
  const re = compilePattern(source);
  if (re instanceof UnsafePatternError) return re.message;
  if (re.test('')) return 'Pattern must not match an empty string';
  return null;
}

/** Screening cost grows with the patterns' combined program size, so a rule set has a budget too. */
export function patternsProblem(patterns: PatternRule[]): string | null {
  const sizes = patterns.map(p => compilePattern(p.pattern)).map(re => (re instanceof SafeRegex ? re.size : 0));
  const total = sizes.reduce((sum, size) => sum + size, 0);
  if (total <= maxTotalSize) return null;
  return `Custom patterns are too complex together (${total} steps, limit ${maxTotalSize}); simplify or merge them`;
}

export const pharmaRecognizer: Recognizer = {
  id: 'pharma',
  recognize(text, rules) {
    const found: Finding[] = [];
    for (const { rule, re } of builtinRegex) {
      const action = rule.action ?? actionFor(rules, rule.kind);
      if (action === 'allow') continue;
      for (const m of text.matchAll(re)) found.push(finding(rule, action, nativeSpan(m)));
    }
    for (const rule of rules.patterns) {
      const action = rule.action ?? actionFor(rules, rule.kind);
      if (action === 'allow') continue;
      const re = compilePattern(rule.pattern);
      if (re instanceof SafeRegex) for (const span of re.spans(text)) found.push(finding(rule, action, span));
      else if (text) found.push(unevaluated(rule, text));
    }
    return found;
  },
};

function finding(rule: PatternRule, action: Finding['action'], [start, end]: [number, number]): Finding {
  return {
    kind: rule.kind,
    start,
    end,
    confidence: rule.id.endsWith('-context') ? 'medium' : 'high',
    action,
    label: rule.label,
    category: rule.id,
  };
}

// A stored pattern RE2 cannot run (saved before patterns were checked against RE2) holds back the whole
// text: skipping it would silently let through what the rule exists to catch.
function unevaluated(rule: PatternRule, text: string): Finding {
  return {
    kind: rule.kind,
    start: 0,
    end: text.length,
    confidence: 'high',
    action: 'block',
    label: rule.label,
    category: rule.id,
    unevaluated: true,
  };
}

/** Capture group 1 when present and matched, else the whole match. */
function nativeSpan(m: RegExpMatchArray): [number, number] {
  const group = (m as any).indices?.[1] as [number, number] | undefined;
  return group ?? [m.index!, m.index! + m[0].length];
}
