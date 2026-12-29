import { hashTerms } from './hash.ts';
import { patternProblem, patternsProblem } from './recognizers/pharma.ts';
import { termTokens } from './hash.ts';
import type { PolicyMatrix, Rules } from './types.ts';

/** Ordinary: warn. Controlled: mask on hosted routes. Private routes: allow with a warning. */
export const defaultPolicy = (): PolicyMatrix => ({
  matrix: {
    ordinary: { hosted: 'warn', private: 'warn' },
    controlled: { hosted: 'mask', private: 'warn' },
  },
  strictPrivate: false,
});

export const defaultRules = (): Rules => ({
  version: 0,
  policy: defaultPolicy(),
  kindActions: {},
  terms: [],
  patterns: [],
});

/** The bundle members receive: glossary only as salted hashes, so terms are not readable from the client. */
export function clientRules(rules: Rules, salt: string): Rules {
  const bundle = { ...rules, terms: [], hashedTerms: hashTerms(rules.terms, salt) };
  if (rules.chat?.serviceId) {
    const { serviceId, ...chat } = rules.chat;
    bundle.chat = chat;
  }
  return bundle;
}

/** Human-readable problems with an admin-supplied rule set; empty means acceptable. */
export function rulesProblems(rules: Rules): string[] {
  const problems: string[] = [];
  if (rules.terms.length > 2000) problems.push('At most 2000 glossary terms');
  if (rules.patterns.length > 50) problems.push('At most 50 custom patterns');
  for (const t of rules.terms)
    if (termTokens(t.term).length === 0) problems.push(`Term "${t.term}" has no letters or digits`);
  for (const p of rules.patterns) {
    const problem = patternProblem(p.pattern);
    if (problem) problems.push(`Pattern ${p.id}: ${problem}`);
  }
  const combined = patternsProblem(rules.patterns);
  if (combined) problems.push(combined);
  return problems;
}
