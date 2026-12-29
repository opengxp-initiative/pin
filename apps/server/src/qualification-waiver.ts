import { z } from 'zod';
import type { FastifyRequest } from 'fastify';
import { purposes } from '@pin/core';
import type { Context } from './context.ts';
import { id, requireValue } from './store.ts';
import { proofFields, proofOf } from './fresh-auth.ts';
import { requireHumanWith } from './duties.ts';
import { configDigest } from './qualification-config.ts';
import { toResolved } from './registry-model.ts';
import { usecaseRevisionId } from './usecase-schemas.ts';
import { jsonDigest } from './manifest-digest.ts';

const waiverBody = z
  .object({
    usecaseVersion: z.number().int().min(1),
    revisionId: z.string().min(1).max(200),
    testsetId: z.string().min(1).max(100),
    reason: z.string().trim().min(10).max(2000),
    ...proofFields,
  })
  .strict();

/**
 * The reasoned waiver in change control: a person with the QA duty who neither ran the tests nor proposed the
 * model revision or the use-case version records that one test set need not have a reviewed passing result for
 * one exact model revision and configuration. It replaces the passing reviewed result for that scope only, is a
 * protected record and a Trail event, and the qualification pack lists it prominently. It is never automatic.
 */
export class QualificationWaiver {
  constructor(private c: Context) {}

  async record(req: FastifyRequest) {
    const { auth, store } = this.c;
    const actor = await auth.actor(req);
    requireHumanWith(actor, ['qa'], 'The QA duty is required to waive a qualification result');
    const usecaseId = this.c.params(req).id;
    const body = waiverBody.parse(this.c.body(req));
    const usecase = await store.get('usecase-revision', usecaseRevisionId(usecaseId, body.usecaseVersion), actor);
    const configuration = usecase?.annex22?.configuration;
    requireValue(
      usecase?.classification === 'controlled-assistance' && configuration,
      'Use-case version not found',
      404,
    );
    requireValue(
      (usecase.annex22.testData?.testsetIds as string[] | undefined)?.includes(body.testsetId),
      'This test set is not part of that use-case version',
      409,
    );
    const revision = await store.get('model-revision', body.revisionId, actor);
    requireValue(
      revision && (configuration.routes as string[]).includes(revision.route),
      'Model revision not found or not bound to this use-case version',
      404,
    );
    const fresh = await auth.requireFreshAuth(
      actor,
      proofOf(body),
      purposes.qualificationWaiver(usecaseId, body.revisionId, body.testsetId),
    );
    const config = configDigest(
      toResolved(revision),
      configuration.mode,
      configuration.preset,
      this.c.config.runtimeEngine,
    );
    return store.exclusive(async tx => {
      const testset = await store.get('testset', body.testsetId, actor, tx);
      requireValue(testset, 'Test set not found', 404);
      const evaluations = await store.list('evaluation', actor, tx);
      const results = evaluations.filter(
        r =>
          r.evaluationType === 'qualification' &&
          r.usecaseId === usecaseId &&
          r.testsetId === body.testsetId &&
          r.configDigest === config,
      );
      requireValue(!results.some(r => r.runBy === actor.id), 'The person who ran the tests cannot waive them', 403);
      requireValue(revision.proposedBy !== actor.id, 'The proposer of this model revision cannot waive its tests', 403);
      requireValue(
        usecase.proposedBy !== actor.id,
        'The proposer of this use-case version cannot waive its tests',
        403,
      );
      const criteriaDigest = jsonDigest(usecase.annex22.acceptanceCriteria);
      const existing = evaluations.find(
        r =>
          r.evaluationType === 'qualification-waiver' &&
          r.usecaseId === usecaseId &&
          r.testsetId === body.testsetId &&
          r.testsetDigest === testset.digest &&
          r.configDigest === config &&
          r.criteriaDigest === criteriaDigest,
      );
      requireValue(!existing, 'A waiver is already recorded for this test set and configuration', 409);
      const waiver = {
        id: id(),
        workspace: actor.workspace,
        evaluationType: 'qualification-waiver',
        meaning: 'waived: the reviewed passing result is replaced by a reasoned waiver',
        usecaseId,
        usecaseVersion: body.usecaseVersion,
        testsetId: body.testsetId,
        testsetDigest: testset.digest,
        criteriaDigest,
        revisionId: revision.id,
        revisionVersion: revision.version,
        route: revision.route,
        configDigest: config,
        reason: body.reason,
        // What existed when the waiver was given, so a reader sees what was waived.
        resultsAtWaiver: results.map(r => ({ id: r.id, verdict: r.verdict })),
        waivedBy: actor.id,
        reviewedBy: actor.id,
        freshAuth: fresh,
        createdAt: new Date().toISOString(),
      };
      await store.put('evaluation', waiver, actor, tx);
      await store.event(actor, 'qualification.waived', waiver, undefined, tx);
      return waiver;
    });
  }
}
