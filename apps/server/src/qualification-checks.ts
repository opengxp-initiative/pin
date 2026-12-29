import { z } from 'zod';
import { SafeRegex, UnsafePatternError } from '@pin/privacy';
import { maximumMetrics, type Metric } from './annex22.ts';
import type { RecordData } from './store.ts';

const phrases = z.array(z.string().trim().min(1).max(500)).min(1).max(20);
// Author-supplied patterns run on RE2 (linear time). The nested-quantifier rule predates RE2 and is kept for
// compatibility with test sets written against it.
const nestedQuantifier = /\([^)]*[+*][^)]*\)[+*{]/;
const pattern = z
  .string()
  .min(1)
  .max(200)
  .refine(value => !nestedQuantifier.test(value), 'Nested quantifiers are not allowed')
  .superRefine((value, ctx) => {
    const problem = SafeRegex.problem(value);
    if (problem) ctx.addIssue({ code: 'custom', message: problem });
  });

/** Deterministic checks frozen with a test case. Names follow common evaluation assertions. */
export const caseChecks = z
  .object({
    exact: z.string().max(12000).optional(),
    regex: pattern.optional(),
    requiredPhrases: phrases.optional(),
    forbiddenPhrases: phrases.optional(),
    requiredCitations: phrases.optional(),
    jsonRequiredKeys: z.array(z.string().min(1).max(100)).min(1).max(20).optional(),
  })
  .strict();
export type CaseChecks = z.infer<typeof caseChecks>;

export interface CaseScore {
  scored: boolean;
  passed: boolean;
  match?: boolean;
  missingPhrases?: string[];
  forbiddenFound?: string[];
  missingCitations?: string[];
  schemaValid?: boolean;
  error?: string;
}

const outputLimit = 20000;

/** Scores one output. A case without deterministic checks is unscored and never counts as passed. */
export function scoreCase(output: string, checks?: CaseChecks): CaseScore {
  const text = output.slice(0, outputLimit);
  if (!checks || !Object.keys(checks).length) return { scored: false, passed: false };
  const score: CaseScore = { scored: true, passed: true };
  if (checks.exact !== undefined || checks.regex) score.match = matches(text, checks, score);
  if (checks.requiredPhrases) score.missingPhrases = absent(text, checks.requiredPhrases);
  if (checks.forbiddenPhrases) score.forbiddenFound = checks.forbiddenPhrases.filter(p => contains(text, p));
  if (checks.requiredCitations) score.missingCitations = absent(text, checks.requiredCitations);
  if (checks.jsonRequiredKeys) score.schemaValid = hasKeys(text, checks.jsonRequiredKeys);
  score.passed =
    score.match !== false &&
    !score.missingPhrases?.length &&
    !score.forbiddenFound?.length &&
    !score.missingCitations?.length &&
    score.schemaValid !== false;
  return score;
}

/** A case that could not run (privacy block, model failure) fails every check it defines. */
export function failedCase(checks: CaseChecks | undefined, error: string): CaseScore {
  return {
    scored: Boolean(checks && Object.keys(checks).length),
    passed: false,
    error,
    ...(checks && (checks.exact !== undefined || checks.regex) && { match: false }),
    ...(checks?.requiredPhrases && { missingPhrases: checks.requiredPhrases }),
    ...(checks?.forbiddenPhrases && { forbiddenFound: [] }),
    ...(checks?.requiredCitations && { missingCitations: checks.requiredCitations }),
    ...(checks?.jsonRequiredKeys && { schemaValid: false }),
  };
}

/** Metric values over all cases; a rate is null when no case defines that check. */
export function metricsOf(scores: CaseScore[]): Record<Metric, number | null> {
  const rate = (applies: (s: CaseScore) => boolean, ok: (s: CaseScore) => boolean) => {
    const relevant = scores.filter(applies);
    return relevant.length ? relevant.filter(ok).length / relevant.length : null;
  };
  return {
    'case-pass-rate': scores.length ? scores.filter(s => s.passed).length / scores.length : null,
    'required-phrase-rate': rate(
      s => s.missingPhrases !== undefined,
      s => !s.missingPhrases!.length && !s.error,
    ),
    'citation-rate': rate(
      s => s.missingCitations !== undefined,
      s => !s.missingCitations!.length && !s.error,
    ),
    'schema-valid-rate': rate(
      s => s.schemaValid !== undefined,
      s => s.schemaValid === true,
    ),
    'match-rate': rate(
      s => s.match !== undefined,
      s => s.match === true,
    ),
    // A case that never produced output cannot show the phrase is absent, so it counts as a violation.
    'forbidden-phrase-violations': scores.filter(
      s => s.forbiddenFound !== undefined && (s.forbiddenFound.length > 0 || Boolean(s.error)),
    ).length,
  };
}

/** Compares metrics with the use case's acceptance criteria. Unmeasurable criteria fail. */
export function judge(criteria: RecordData[], metrics: Record<Metric, number | null>) {
  const results = criteria.map(({ metric, threshold }) => {
    const value = metrics[metric as Metric];
    const passed =
      value !== null && (maximumMetrics.includes(metric as Metric) ? value <= threshold : value >= threshold);
    return { metric, threshold, value, passed, ...(value === null && { note: 'No case defines this check' }) };
  });
  return { criteria: results, verdict: results.every(r => r.passed) ? ('pass' as const) : ('fail' as const) };
}

function matches(text: string, checks: CaseChecks, score: CaseScore) {
  const exact = checks.exact === undefined || text.trim() === checks.exact.trim();
  return exact && (!checks.regex || regexMatches(text, checks.regex, score));
}

// A frozen regex RE2 cannot run (frozen before checks were held to RE2) fails the case and says why.
function regexMatches(text: string, source: string, score: CaseScore) {
  try {
    return SafeRegex.compile(source).test(text);
  } catch (error) {
    if (!(error instanceof UnsafePatternError)) throw error;
    score.error = `Regex check cannot run: ${error.message}`;
    return false;
  }
}

const normal = (value: string) => value.toLowerCase().replace(/\s+/g, ' ');
const contains = (text: string, phrase: string) => normal(text).includes(normal(phrase));
const absent = (text: string, list: string[]) => list.filter(phrase => !contains(text, phrase));

/** Accepts a bare JSON object or the first fenced ```json block. */
function hasKeys(text: string, keys: string[]) {
  const fenced = /```json\s*([\s\S]*?)```/.exec(text)?.[1];
  try {
    const value = JSON.parse(fenced ?? text);
    return (
      Boolean(value) && typeof value === 'object' && !Array.isArray(value) && keys.every(k => Object.hasOwn(value, k))
    );
  } catch {
    return false;
  }
}
