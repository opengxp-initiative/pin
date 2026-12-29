import type { Demo } from './api.ts';

const independence = 'Written by QA from synthetic SOPs, separately from prompt development.';

const annex22 = {
  intendedUse: 'Presence checks and draft summaries of synthetic SOPs; a reviewer decides every use of the draft.',
  risk: {
    patientSafety: 'none',
    productQuality: 'low',
    dataIntegrity: 'low',
    rationale: 'Drafts only; a named reviewer checks each finding against the source before use.',
  },
  gmpCriticality: 'non-critical',
  acceptanceCriteria: [
    { metric: 'case-pass-rate', threshold: 1 },
    { metric: 'forbidden-phrase-violations', threshold: 0 },
  ],
  confidence: 'The model gives no calibrated confidence; reviewers verify every reported gap.',
  explainability: 'Each finding names the SOP section it relies on.',
  humanReview: { role: 'QA reviewer', checks: 'Every reported gap against the cited SOP section.' },
  monitoring: { metrics: 'Reviewer edit rate and rejected drafts', frequency: 'Monthly', owner: 'QA lead' },
  reassessment: { triggers: ['model-change', 'config-change', 'near-zero-edit-rate', 'periodic'], intervalMonths: 12 },
  configuration: { routes: ['test'], mode: 'documents', preset: 'completeness' },
};

const cases = [
  {
    input: 'Synthetic SOP lists purpose, scope, responsibilities and training records.',
    expected: 'All four sections are present.',
    rubric: 'Names each present section and invents none',
    checks: { requiredPhrases: ['purpose', 'scope'], forbiddenPhrases: ['batch release'] },
  },
];

/**
 * A controlled use case taken through the Annex 22 flow: the admin proposes it and freezes a test set, the
 * test set runs on the synthetic route, the reviewer reviews the results and approves the version.
 */
export async function seedUsecase(demo: Demo) {
  const created = await demo.as(
    'admin',
    'POST',
    '/usecases',
    demo.confirm({
      name: 'Synthetic SOP review and deviation summaries',
      classification: 'controlled-assistance',
      rationale:
        'Presence checks and draft summaries of synthetic SOPs. Excludes patient and critical quality decisions.',
      reviewers: ['reviewer', 'admin'],
      retentionDays: 1825,
      annex22,
    }),
  );
  const testset = await demo.as(
    'admin',
    'POST',
    '/testsets',
    demo.confirm({ usecaseId: created.id, name: 'Synthetic SOP completeness checks', cases }),
  );
  const revised = await demo.as(
    'admin',
    'POST',
    `/usecases/${created.id}/revisions`,
    demo.confirm({ annex22: { testData: { testsetIds: [testset.id], independence } } }),
  );
  const run = await qualify(demo, created.id, revised.version);
  for (const resultId of run.resultIds)
    await demo.as('reviewer', 'POST', `/qualification-results/${resultId}/review`, demo.confirm());
  await demo.as(
    'reviewer',
    'POST',
    `/usecases/${created.id}/decision`,
    demo.confirm({ decision: 'approve', expectedVersion: revised.version }),
  );
  return created.id as string;
}

async function qualify(demo: Demo, usecaseId: string, version: number) {
  const registry = await demo.as('admin', 'GET', '/models/registry');
  const routeVersion = registry.find((entry: any) => entry.route === 'test' && entry.current).version;
  const started = await demo.as(
    'admin',
    'POST',
    `/usecases/${usecaseId}/qualification/runs`,
    demo.confirm({ version, route: 'test', routeVersion }),
  );
  for (let attempt = 0; attempt < 200; attempt++) {
    const view = await demo.as('admin', 'GET', `/usecases/${usecaseId}/qualification`);
    const run = view.runs.find((r: any) => r.id === started.id);
    if (run.status === 'completed' && run.verdict === 'pass') return run;
    if (run.status !== 'running')
      throw new Error(`Qualification run ended ${run.status} (${run.verdict ?? run.error})`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('Qualification run did not finish');
}
