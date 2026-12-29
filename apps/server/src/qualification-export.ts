import type { Context } from './context.ts';
import { requireValue, type Actor, type RecordData } from './store.ts';
import type { CaseChecks } from './qualification-checks.ts';

/**
 * Test sets and results in formats external evaluation tools read, so QA can re-score them with
 * Inspect AI (JSONL dataset: id, input, target, metadata) or promptfoo (tests with assertions).
 * Pin's own runner stays the only path that dispatches to models under Pin's admission controls.
 */
export class QualificationExport {
  constructor(private c: Context) {}

  async export(actor: Actor, usecaseId: string) {
    const { store } = this.c;
    requireValue(await store.get('usecase', usecaseId, actor), 'Use case not found', 404);
    const testsets = (await store.list('testset', actor)).filter(set => set.usecaseId === usecaseId);
    const results = (await store.list('evaluation', actor)).filter(
      r => r.evaluationType === 'qualification' && r.usecaseId === usecaseId,
    );
    await store.event(actor, 'qualification.dataset-exported', {
      usecaseId,
      testsetIds: testsets.map(set => set.id),
      resultIds: results.map(result => result.id),
    });
    return {
      usecaseId,
      testsets: testsets.map(set => ({
        testsetId: set.id,
        name: set.name,
        digest: set.digest,
        inspectJsonl: jsonl(set.cases.map((item: RecordData, index: number) => inspectSample(set, item, index))),
        promptfooTests: set.cases.map((item: RecordData, index: number) => promptfooTest(set, item, index)),
      })),
      resultsJsonl: jsonl(results.flatMap(resultRows)),
    };
  }
}

function inspectSample(set: RecordData, item: RecordData, index: number) {
  return {
    id: `${set.id}:${index}`,
    input: item.input,
    target: item.expected,
    metadata: { testsetId: set.id, testsetDigest: set.digest, rubric: item.rubric, checks: item.checks ?? null },
  };
}

function promptfooTest(set: RecordData, item: RecordData, index: number) {
  return {
    description: `${set.name} case ${index + 1}`,
    vars: { input: item.input },
    assert: assertions(item.checks),
    metadata: { testsetId: set.id, testsetDigest: set.digest, caseIndex: index, rubric: item.rubric },
  };
}

/** Pin normalises whitespace in phrase checks; promptfoo's icontains does not, so results may differ slightly. */
function assertions(checks: CaseChecks | undefined) {
  if (!checks) return [];
  return [
    ...(checks.exact !== undefined ? [{ type: 'equals', value: checks.exact }] : []),
    ...(checks.regex ? [{ type: 'regex', value: checks.regex }] : []),
    ...(checks.requiredPhrases ?? []).map(value => ({ type: 'icontains', value })),
    ...(checks.requiredCitations ?? []).map(value => ({ type: 'icontains', value, metric: 'citation' })),
    ...(checks.forbiddenPhrases ?? []).map(value => ({ type: 'not-icontains', value })),
    ...(checks.jsonRequiredKeys
      ? [{ type: 'is-json', value: { type: 'object', required: checks.jsonRequiredKeys } }]
      : []),
  ];
}

function resultRows(result: RecordData) {
  return result.cases.map((item: RecordData) => ({
    resultId: result.id,
    testsetId: result.testsetId,
    testsetDigest: result.testsetDigest,
    caseIndex: item.index,
    route: result.route,
    revisionId: result.revisionId,
    configDigest: result.configDigest,
    criteriaDigest: result.criteriaDigest,
    output: item.output,
    outputDigest: item.outputDigest,
    score: item.score,
    resultVerdict: result.verdict,
  }));
}

const jsonl = (rows: unknown[]) => rows.map(row => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : '');
