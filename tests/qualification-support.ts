import assert from 'node:assert/strict';
import type { TestService } from './harness.ts';

/** A complete Annex 22 record bound to the synthetic `test` route; pass test set ids to make it approvable. */
export function annex22(testsetIds?: string[], extra: Record<string, unknown> = {}) {
  return {
    intendedUse: 'Presence checking of synthetic SOP sections; drafts only, a person decides.',
    risk: {
      patientSafety: 'none',
      productQuality: 'low',
      dataIntegrity: 'low',
      rationale: 'Output is a draft checklist reviewed by a person before any use.',
    },
    gmpCriticality: 'non-critical',
    acceptanceCriteria: [
      { metric: 'case-pass-rate', threshold: 1 },
      { metric: 'forbidden-phrase-violations', threshold: 0 },
    ],
    confidence: 'No model confidence score; reviewers check every finding.',
    explainability: 'Findings cite the section headings they rely on.',
    humanReview: { role: 'QA reviewer', checks: 'Each reported gap against the source SOP.' },
    monitoring: { metrics: 'Reviewer edit rate per month', frequency: 'Monthly', owner: 'QA lead' },
    reassessment: { triggers: ['model-change', 'config-change', 'periodic'], intervalMonths: 12 },
    configuration: { routes: ['test'], mode: 'documents', preset: 'completeness' },
    ...(testsetIds && {
      testData: { testsetIds, independence: 'Written by QA separately from prompt development.' },
    }),
    ...extra,
  };
}

export const passingCase = {
  input: 'Synthetic SOP lists purpose, scope and responsibilities.',
  expected: 'All three sections are present.',
  rubric: 'Names each present section',
  checks: { requiredPhrases: ['purpose', 'scope'], forbiddenPhrases: ['batch release'] },
};

/** Drives the public API through the Annex 22 flow: freeze, complete, run, review, approve. */
export class Qualifier {
  constructor(
    private service: TestService,
    private tokens: Record<string, string>,
    private password: string,
  ) {}

  call(who: string, method: string, path: string, body?: unknown) {
    return this.service.request(method, path, this.tokens[who], body);
  }

  async freeze(usecaseId: string, cases: unknown[] = [passingCase], who = 'admin') {
    const frozen = await this.call(who, 'POST', '/testsets', {
      usecaseId,
      name: 'Synthetic SOP checks',
      cases,
      reason: 'Freeze independent synthetic cases',
      password: this.password,
    });
    assert.equal(frozen.status, 200, JSON.stringify(frozen.body));
    return frozen.body;
  }

  /** Revises the use case so it references `testsetIds`; returns the new version. */
  async reference(usecaseId: string, testsetIds: string[], extra: Record<string, unknown> = {}) {
    const revised = await this.call('admin', 'POST', `/usecases/${usecaseId}/revisions`, {
      annex22: { testData: { testsetIds, independence: 'Written by QA separately from prompt development.' } },
      reason: 'Reference the frozen test set',
      password: this.password,
      ...extra,
    });
    assert.equal(revised.status, 200, JSON.stringify(revised.body));
    return revised.body.version as number;
  }

  /** Starts a run and waits for it to settle. */
  async run(usecaseId: string, version: number, routeVersion?: number, route = 'test', who = 'admin') {
    const started = await this.call(who, 'POST', `/usecases/${usecaseId}/qualification/runs`, {
      version,
      route,
      routeVersion: routeVersion ?? (await this.currentVersion(route)),
      reason: 'Qualify on the synthetic route',
      password: this.password,
    });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    for (let i = 0; i < 200; i++) {
      const view = (await this.call(who, 'GET', `/usecases/${usecaseId}/qualification`)).body;
      const run = view.runs.find((r: any) => r.id === started.body.id);
      if (run.status !== 'running') return { run, view };
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error('Qualification run did not finish');
  }

  async review(resultId: string, who = 'reviewer') {
    return this.call(who, 'POST', `/qualification-results/${resultId}/review`, {
      reason: 'Checked outputs against the frozen cases',
      password: this.password,
    });
  }

  /** Runs and reviews every result of a run; returns the run. */
  async runAndReview(usecaseId: string, version: number, routeVersion?: number) {
    const { run } = await this.run(usecaseId, version, routeVersion);
    for (const resultId of run.resultIds) assert.equal((await this.review(resultId)).status, 200);
    return run;
  }

  decide(usecaseId: string, version: number, decision = 'approve', who = 'reviewer') {
    return this.call(who, 'POST', `/usecases/${usecaseId}/decision`, {
      decision,
      expectedVersion: version,
      reason: 'Reviewed scope, exclusions and qualification results',
      password: this.password,
    });
  }

  /** From a proposed controlled use case to an approved, qualified version. Returns that version. */
  async qualifyAndApprove(usecaseId: string) {
    const testset = await this.freeze(usecaseId);
    const version = await this.reference(usecaseId, [testset.id]);
    await this.runAndReview(usecaseId, version);
    const decided = await this.decide(usecaseId, version);
    assert.equal(decided.status, 200, JSON.stringify(decided.body));
    return version;
  }

  async currentVersion(route: string) {
    const entries = (await this.call('admin', 'GET', '/models/registry')).body;
    return entries.find((e: any) => e.route === route && e.current).version as number;
  }
}
