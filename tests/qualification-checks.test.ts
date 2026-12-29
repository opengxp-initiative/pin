import { test } from 'node:test';
import assert from 'node:assert/strict';
import { caseChecks, failedCase, judge, metricsOf, scoreCase } from '../apps/server/src/qualification-checks.ts';

// @req FR-08 M2-2
test('deterministic checks score phrases, citations, regex, exact match and JSON keys', () => {
  const output = 'Gaps: none. See [SOP-12 §4.2]. ```json\n{"gaps": [], "summary": "ok"}\n```';
  const passed = scoreCase(output, {
    requiredPhrases: ['GAPS:  none'],
    requiredCitations: ['[SOP-12 §4.2]'],
    forbiddenPhrases: ['batch release'],
    regex: 'SOP-\\d+',
    jsonRequiredKeys: ['gaps', 'summary'],
  });
  assert.equal(passed.passed, true, JSON.stringify(passed));
  const failed = scoreCase('Batch release approved.', {
    exact: 'No gaps',
    forbiddenPhrases: ['batch release'],
    requiredCitations: ['[SOP-12]'],
    jsonRequiredKeys: ['gaps'],
  });
  assert.deepEqual(failed, {
    scored: true,
    passed: false,
    match: false,
    forbiddenFound: ['batch release'],
    missingCitations: ['[SOP-12]'],
    schemaValid: false,
  });
  assert.deepEqual(scoreCase('anything', undefined), { scored: false, passed: false });
});

// @req FR-08
test('criteria compare rates and violation counts; unmeasurable criteria and failed cases fail', () => {
  const scores = [
    scoreCase('purpose and scope', { requiredPhrases: ['purpose'] }),
    failedCase({ requiredPhrases: ['purpose'], forbiddenPhrases: ['x'] }, 'Blocked by privacy screening'),
  ];
  const metrics = metricsOf(scores);
  assert.equal(metrics['case-pass-rate'], 0.5);
  assert.equal(metrics['forbidden-phrase-violations'], 1);
  assert.equal(metrics['citation-rate'], null);
  const judged = judge(
    [
      { metric: 'required-phrase-rate', threshold: 0.5 },
      { metric: 'citation-rate', threshold: 0 },
    ],
    metrics,
  );
  assert.equal(judged.verdict, 'fail');
  assert.deepEqual(
    judged.criteria.map(c => c.passed),
    [true, false],
  );
});

// @req FR-08
test('catastrophic regular expressions are refused when a test set is frozen', () => {
  assert.equal(caseChecks.safeParse({ regex: '(a+)+$' }).success, false);
  assert.equal(caseChecks.safeParse({ regex: '([' }).success, false);
  assert.equal(caseChecks.safeParse({ regex: '^SOP-\\d{2}' }).success, true);
});

// @req FR-08
test('a required JSON key must be a member of the output, not a name every object inherits', () => {
  const checks = { jsonRequiredKeys: ['constructor'] };
  assert.equal(scoreCase('{"summary": "ok"}', checks).schemaValid, false);
  assert.equal(scoreCase('{"constructor": "Synthetic builder"}', checks).schemaValid, true);
});
