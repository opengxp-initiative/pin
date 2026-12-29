import type { ResolvedModelRoute } from '@pin/core';
import type { Context } from './context.ts';
import { requireValue, type Actor, type Db, type RecordData, type Scope } from './store.ts';
import { annex22Gaps } from './annex22.ts';
import { configDigest } from './qualification-config.ts';
import { headId, revisionId as modelRevisionId, toResolved } from './registry-model.ts';
import { usecaseRevisionId } from './usecase-schemas.ts';
import { jsonDigest } from './manifest-digest.ts';

export interface Awaiting {
  usecaseId: string;
  usecaseName: string;
  usecaseVersion: number;
  testsetId: string;
  testsetName: string;
  /** What is still needed: a passing result, or its review by a second person. */
  missing: 'passing result' | 'second-person review';
}

/**
 * Ties model and configuration changes to qualification: a controlled use case may only use a route revision
 * and configuration for which every frozen test set it references has a passing, config-bound result that a
 * second person (not the one who ran it) has recorded as reviewed, or for which a QA waiver is on record.
 * Use-case versions approved before Annex 22 fields existed carry no qualified configuration and are not gated.
 */
export class ChangeControl {
  constructor(private c: Context) {}

  /**
   * Test sets of this use-case version still lacking a reviewed, passing result for this exact revision and
   * configuration. `excluded` names people whose review does not count here (such as the revision's proposer).
   */
  async awaiting(
    scope: Scope,
    usecase: RecordData,
    route: ResolvedModelRoute,
    tx?: Db,
    excluded: string[] = [],
  ): Promise<Awaiting[]> {
    const { testData, configuration, acceptanceCriteria } = usecase.annex22;
    const config = configDigest(route, configuration.mode, configuration.preset, this.c.config.runtimeEngine);
    const criteria = jsonDigest(acceptanceCriteria);
    const evaluations = await this.c.store.list('evaluation', scope, tx);
    const reviews = evaluations.filter(r => r.evaluationType === 'qualification-review');
    const reviewed = (result: RecordData) =>
      reviews.some(r => r.resultId === result.id && r.reviewedBy !== result.runBy && !excluded.includes(r.reviewedBy));
    const waivers = evaluations.filter(r => r.evaluationType === 'qualification-waiver');
    const passing = evaluations.filter(
      r =>
        r.evaluationType === 'qualification' &&
        r.usecaseId === usecase.usecaseId &&
        r.configDigest === config &&
        r.criteriaDigest === criteria &&
        r.verdict === 'pass',
    );
    const awaiting: Awaiting[] = [];
    for (const testsetId of testData.testsetIds as string[]) {
      const set = await this.c.store.get('testset', testsetId, scope, tx);
      const results = passing.filter(r => r.testsetId === testsetId && r.testsetDigest === set?.digest);
      // A waiver binds the same use case, test-set digest, criteria and configuration a reviewed result would.
      const waived = waivers.some(
        w =>
          w.usecaseId === usecase.usecaseId &&
          w.testsetId === testsetId &&
          w.testsetDigest === set?.digest &&
          w.configDigest === config &&
          w.criteriaDigest === criteria &&
          !excluded.includes(w.waivedBy),
      );
      if (waived || results.some(reviewed)) continue;
      awaiting.push({
        usecaseId: usecase.usecaseId,
        usecaseName: usecase.name,
        usecaseVersion: usecase.version,
        testsetId,
        testsetName: set?.name ?? testsetId,
        missing: results.length ? 'second-person review' : 'passing result',
      });
    }
    return awaiting;
  }

  /** Approval of a controlled use-case version: complete Annex 22 record and qualified bound routes. */
  async requireUsecaseApproval(scope: Scope, usecase: RecordData, tx: Db) {
    if (usecase.classification !== 'controlled-assistance') return;
    const gaps = annex22Gaps(usecase.annex22);
    requireValue(!gaps.length, `Annex 22 record incomplete: ${gaps.join('; ')}`, 409);
    await this.requireOwnTestsets(scope, usecase, tx);
    const awaiting: Awaiting[] = [];
    for (const route of usecase.annex22.configuration.routes as string[]) {
      const current = await this.approvedRoute(scope, route, tx);
      requireValue(current, `Bound model route ${route} has no approved revision`, 409);
      awaiting.push(...(await this.awaiting(scope, usecase, current, tx)));
    }
    requireValue(!awaiting.length, awaitingMessage('This use-case version', awaiting), 409);
  }

  /** Approval of a model revision: every approved controlled use case bound to its route must be qualified on it. */
  async requireModelApproval(scope: Scope, revision: RecordData, tx: Db) {
    const awaiting = await this.awaitingForRevision(scope, toResolved(revision), tx, [revision.proposedBy]);
    requireValue(
      !awaiting.length,
      awaitingMessage(`Model revision ${revision.route} v${revision.version}`, awaiting),
      409,
    );
  }

  /** For a model revision, the reviewer must also differ from the person who proposed the revision. */
  async awaitingForRevision(scope: Scope, route: ResolvedModelRoute, tx?: Db, excluded: string[] = []) {
    const awaiting: Awaiting[] = [];
    for (const usecase of await this.boundUsecases(scope, route.route, tx))
      awaiting.push(...(await this.awaiting(scope, usecase, route, tx, excluded)));
    return awaiting;
  }

  /** Dispatch re-check for controlled runs: route, mode and preset qualified, results present for the frozen route. */
  async requireQualifiedRun(actor: Actor, run: RecordData) {
    if (run.profile !== 'controlled' || !run.usecaseId) return;
    const usecase = await this.c.store.get(
      'usecase-revision',
      usecaseRevisionId(run.usecaseId, run.usecaseVersion),
      actor,
    );
    const configuration = usecase?.annex22?.configuration;
    if (!configuration) return;
    requireValue(
      configuration.routes.includes(run.model),
      `Model route ${run.model} is not qualified for this use case; qualified routes: ${configuration.routes.join(', ')}`,
      409,
    );
    requireValue(
      run.mode === configuration.mode && run.preset === configuration.preset,
      `This use case is qualified for ${configuration.mode} runs with the ${configuration.preset} preset only`,
      409,
    );
    const awaiting = await this.awaiting(actor, usecase, run.modelConfig);
    requireValue(!awaiting.length, awaitingMessage(`Model route ${run.model}`, awaiting), 409);
  }

  /** Approved controlled use-case versions whose qualified configuration names this route. */
  async boundUsecases(scope: Scope, route: string, tx?: Db) {
    const bound: RecordData[] = [];
    for (const head of await this.c.store.list('usecase', scope, tx)) {
      if (head.approvedVersion == null) continue;
      const usecase = await this.c.store.get(
        'usecase-revision',
        usecaseRevisionId(head.id, head.approvedVersion),
        scope,
        tx,
      );
      const routes: string[] = usecase?.annex22?.configuration?.routes ?? [];
      if (usecase?.classification === 'controlled-assistance' && routes.includes(route)) bound.push(usecase);
    }
    return bound;
  }

  private async requireOwnTestsets(scope: Scope, usecase: RecordData, tx: Db) {
    for (const id of usecase.annex22.testData.testsetIds as string[]) {
      const set = await this.c.store.get('testset', id, scope, tx);
      requireValue(
        set?.usecaseId === usecase.usecaseId,
        `Test set ${id} is not a frozen test set of this use case`,
        409,
      );
    }
  }

  private async approvedRoute(scope: Scope, route: string, tx: Db) {
    const head = await this.c.store.get('model', headId(route), scope, tx);
    if (head?.approvedVersion == null) return undefined;
    const revision = await this.c.store.get('model-revision', modelRevisionId(route, head.approvedVersion), scope, tx);
    return revision && toResolved(revision);
  }
}

export function awaitingMessage(subject: string, awaiting: Awaiting[]) {
  const names = awaiting.map(a => `${a.usecaseName} v${a.usecaseVersion} › ${a.testsetName} (${a.missing})`);
  return `${subject} is awaiting test results for: ${names.join(', ')}. Run the frozen test sets against this exact revision and configuration, then have a second person review the results.`;
}
