import type { EventType } from '@pin/core/events';
import type { ResolvedModelRoute } from '@pin/core';
import { requireAdmitted } from './model-routing.ts';
import { createEngine, runLimits, type EngineRunner } from '@pin/runtime-pi';
import type { Context } from './context.ts';
import { digest, id, requireValue, type Actor, type RecordData } from './store.ts';
import {
  admissionPricing,
  chargesBudget,
  headId,
  revisionId as modelRevisionId,
  toResolved,
} from './registry-model.ts';
import { usecaseRevisionId } from './usecase-schemas.ts';
import { PrivacyEnforcement } from './privacy-enforce.ts';
import { modelDispatch } from './model-dispatch.ts';
import { brokerTools } from './tools.ts';
import { configDigest, qualifiedConfig } from './qualification-config.ts';
import { failedCase, judge, metricsOf, scoreCase, type CaseScore } from './qualification-checks.ts';
import { lockStranded, strandedRecords } from './instance-lease.ts';
import { jsonDigest } from './manifest-digest.ts';

export interface StartRequest {
  version: number;
  route: string;
  routeVersion: number;
  reason: string;
}
type Plan = { run: RecordData; usecase: RecordData; route: ResolvedModelRoute; testsets: RecordData[] };

/**
 * Runs a use case's frozen test sets against one exact Registry revision, which may still be proposed.
 * Every case goes through the server's own admission: policy, privacy screening, budget and the Trail.
 * Results are immutable `evaluation` records bound to the revision, configuration and criteria digests.
 */
export class QualificationRunner {
  // The engine runs use, so a result's configuration digest (which names the engine) describes what was tested.
  private engine: EngineRunner;
  private privacy: PrivacyEnforcement;

  constructor(private c: Context) {
    this.engine = createEngine(c.config.runtimeEngine, { allowTestProvider: c.config.testProvider });
    this.privacy = new PrivacyEnforcement(c);
  }

  /** Admits and records the run, then executes it in the background. Returns the running record. */
  async start(actor: Actor, usecaseId: string, request: StartRequest) {
    const plan = await this.plan(actor, usecaseId, request);
    await this.c.store.transaction(async tx => {
      await this.c.store.put('qualification-run', plan.run, actor, tx);
      await this.c.store.event(actor, 'qualification.started', startedEvent(plan.run), plan.run.id, tx);
    });
    void this.execute(actor, plan).catch(error => this.c.app.log.error({ err: error }, 'qualification run failed'));
    return plan.run;
  }

  /** Background worker: a run whose instance stopped or lost its lease is marked interrupted, never resumed. */
  async recover(unheld = true) {
    const store = this.c.store;
    for (const row of await strandedRecords(store, 'qualification-run', `data->>'status' = 'running'`, unheld))
      await store.transaction(async tx => {
        const run = await lockStranded(store, tx, 'qualification-run', row, ['running']);
        if (!run) return;
        await store.put('qualification-run', { ...run, status: 'interrupted' }, row, tx);
        await store.event(
          { id: 'service', workspace: run.workspace },
          'qualification.interrupted',
          { usecaseId: run.usecaseId, reason: 'Server instance stopped or lost its lease; no automatic replay' },
          run.id,
          tx,
        );
      });
  }

  private async plan(actor: Actor, usecaseId: string, request: StartRequest): Promise<Plan> {
    const usecase = await this.c.store.get('usecase-revision', usecaseRevisionId(usecaseId, request.version), actor);
    requireValue(usecase, 'Use case version not found', 404);
    const { testData, acceptanceCriteria, configuration } = usecase.annex22 ?? {};
    requireValue(
      testData && acceptanceCriteria && configuration,
      'This version needs test data, acceptance criteria and a qualified configuration before it can be tested',
      409,
    );
    requireValue(
      configuration.routes.includes(request.route),
      'The route is not part of this use case’s qualified configuration',
      409,
    );
    const route = await this.candidate(actor, request.route, request.routeVersion);
    await this.admitRoute(actor, route);
    const testsets = await this.testsets(actor, usecase);
    const run = {
      id: id(),
      workspace: actor.workspace,
      usecaseId,
      usecaseVersion: usecase.version,
      route: route.route,
      revisionId: route.revisionId,
      revisionVersion: route.version,
      configDigest: configDigest(route, configuration.mode, configuration.preset, this.c.config.runtimeEngine),
      criteriaDigest: jsonDigest(acceptanceCriteria),
      testsetIds: testsets.map(set => set.id),
      status: 'running',
      heldBy: this.c.instance.id,
      startedBy: actor.id,
      reason: request.reason,
      startedAt: new Date().toISOString(),
      resultIds: [] as string[],
    };
    return { run, usecase, route, testsets };
  }

  /** Only a proposed revision or the current approved one may be tested; rejected and retired ones may not. */
  private async candidate(actor: Actor, route: string, version: number) {
    const head = await this.c.store.get('model', headId(route), actor);
    const revision = await this.c.store.get('model-revision', modelRevisionId(route, version), actor);
    requireValue(head && revision, 'Model route version not found', 404);
    const status = head.versions[version]?.status;
    requireValue(
      status === 'proposed' || (status === 'approved' && head.approvedVersion === version),
      'Only a proposed revision or the current approved revision can be tested',
      409,
    );
    return toResolved(revision);
  }

  /** Same egress rule as a run (invariant 12), then the budget precheck for a paid route. */
  private async admitRoute(actor: Actor, route: ResolvedModelRoute) {
    requireAdmitted(route, await this.c.auth.policy(actor), this.c.config.testProvider);
    if (chargesBudget(route)) await this.c.budget.precheck(actor, admissionPricing(route).credentialRef);
  }

  private async testsets(actor: Actor, usecase: RecordData) {
    const sets: RecordData[] = [];
    for (const testsetId of usecase.annex22.testData.testsetIds as string[]) {
      const set = await this.c.store.get('testset', testsetId, actor);
      requireValue(
        set && set.usecaseId === usecase.usecaseId,
        `Test set ${testsetId} is not a frozen set of this use case`,
        409,
      );
      sets.push(set);
    }
    return sets;
  }

  private async execute(actor: Actor, plan: Plan) {
    try {
      const verdicts: string[] = [];
      for (const testset of plan.testsets) {
        const scores = [];
        for (const [index, testcase] of (testset.cases as RecordData[]).entries())
          scores.push({ index, ...(await this.runCase(actor, plan, testcase)) });
        verdicts.push(await this.recordResult(actor, plan, testset, scores));
      }
      const verdict = verdicts.every(v => v === 'pass') ? 'pass' : 'fail';
      await this.finish(actor, plan.run, { status: 'completed', verdict }, 'qualification.completed');
    } catch (error: any) {
      await this.finish(actor, plan.run, { status: 'failed', error: safeError(error) }, 'qualification.failed');
    }
  }

  /** One frozen case through screening, admission and the engine. Failures are scored, never retried. */
  private async runCase(actor: Actor, plan: Plan, testcase: RecordData) {
    const { route, run } = plan;
    try {
      const screened = await this.privacy.enforce(actor, testcase.input, {
        profile: 'controlled',
        route,
        entry: 'qualification',
      });
      await this.privacy.record(actor, screened.outcome, run.id);
      const toolRun = { id: run.id, workspace: run.workspace, mode: plan.usecase.annex22.configuration.mode };
      const dispatch = await modelDispatch(this.c, actor, route, {
        runId: run.id,
        outputCap: runLimits(route).maxOutputTokens,
        purpose: 'qualification',
        // Current membership, credential and route policy are checked before every model call, as for runs.
        authorize: async () => {
          await this.c.auth.authorize(actor, toolRun);
          await this.admitRoute(actor, route);
          requireValue(
            await this.c.instance.isLive(),
            'This server instance lost its lease; the case was not sent',
            503,
          );
        },
      });
      const result = await this.engine.run(
        {
          runId: run.id,
          input: screened.text,
          model: route.route,
          route,
          preset: plan.usecase.annex22.configuration.preset,
          ...dispatch.target,
          tools: brokerTools(this.c, actor, toolRun),
        },
        { onEvent: async () => undefined, ...dispatch.callbacks },
      );
      return { output: result.output, score: scoreCase(result.output, testcase.checks) };
    } catch (error: any) {
      return { output: '', score: failedCase(testcase.checks, safeError(error)) };
    }
  }

  private async recordResult(
    actor: Actor,
    plan: Plan,
    testset: RecordData,
    cases: { index: number; output: string; score: CaseScore }[],
  ) {
    const { run, usecase, route } = plan;
    const metrics = metricsOf(cases.map(item => item.score));
    const judged = judge(usecase.annex22.acceptanceCriteria, metrics);
    const { mode, preset } = usecase.annex22.configuration;
    const result = {
      id: id(),
      workspace: run.workspace,
      evaluationType: 'qualification',
      qualificationRunId: run.id,
      usecaseId: run.usecaseId,
      usecaseVersion: run.usecaseVersion,
      acceptanceCriteria: usecase.annex22.acceptanceCriteria,
      criteriaDigest: run.criteriaDigest,
      testsetId: testset.id,
      testsetName: testset.name,
      testsetDigest: testset.digest,
      route: route.route,
      revisionId: route.revisionId,
      revisionVersion: route.version,
      configDigest: run.configDigest,
      config: qualifiedConfig(route, mode, preset, this.c.config.runtimeEngine),
      cases: cases.map(({ index, output, score }) => ({ index, outputDigest: digest(output), output, score })),
      metrics,
      ...judged,
      runBy: actor.id,
      createdAt: new Date().toISOString(),
    };
    await this.c.store.transaction(async tx => {
      await this.c.store.put('evaluation', result, actor, tx);
      await this.c.store.event(actor, 'qualification.result', resultEvent(result), run.id, tx);
    });
    run.resultIds.push(result.id);
    return result.verdict;
  }

  private async finish(
    actor: Actor,
    run: RecordData,
    outcome: RecordData,
    type: Extract<EventType, `qualification.${string}`>,
  ) {
    Object.assign(run, outcome, { completedAt: new Date().toISOString() });
    await this.c.store.transaction(async tx => {
      await tx.query(`SELECT 1 FROM records WHERE kind='qualification-run' AND workspace=$1 AND id=$2 FOR UPDATE`, [
        run.workspace,
        run.id,
      ]);
      // Recovery elsewhere already closed it as interrupted; its results stay, the verdict is not claimed.
      if ((await this.c.store.get('qualification-run', run.id, actor, tx))?.status !== 'running') return;
      await this.c.store.put('qualification-run', run, actor, tx);
      await this.c.store.event(
        actor,
        type,
        { usecaseId: run.usecaseId, ...outcome, resultIds: run.resultIds },
        run.id,
        tx,
      );
    });
  }
}

const startedEvent = (run: RecordData) => ({
  usecaseId: run.usecaseId,
  usecaseVersion: run.usecaseVersion,
  route: run.route,
  revisionId: run.revisionId,
  configDigest: run.configDigest,
  criteriaDigest: run.criteriaDigest,
  testsetIds: run.testsetIds,
  reason: run.reason,
});

const resultEvent = (result: RecordData) => ({
  usecaseId: result.usecaseId,
  resultId: result.id,
  testsetId: result.testsetId,
  testsetDigest: result.testsetDigest,
  revisionId: result.revisionId,
  configDigest: result.configDigest,
  criteriaDigest: result.criteriaDigest,
  verdict: result.verdict,
  metrics: result.metrics,
  outputDigests: result.cases.map((item: RecordData) => item.outputDigest),
});

const safeError = (error: any) => String(error?.message ?? 'Case failed').replace(/sk-[\w-]+/g, '[redacted]');
