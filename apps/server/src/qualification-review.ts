import { z } from 'zod';
import type { FastifyRequest } from 'fastify';
import { purposes } from '@pin/core';
import type { Context } from './context.ts';
import { id, requireValue } from './store.ts';
import { proofFields, proofOf } from './fresh-auth.ts';

import { revisionId as modelRevisionId } from './registry-model.ts';
import { jsonDigest } from './manifest-digest.ts';

const reviewBody = z.object({ reason: z.string().min(3).max(2000), ...proofFields }).strict();

/**
 * The second person in change control: someone other than the one who ran the tests or proposed the model
 * revision records that they reviewed a qualification result. Only reviewed passing results unlock approval.
 */
export class QualificationReview {
  constructor(private c: Context) {}

  async record(req: FastifyRequest) {
    const { auth, store } = this.c;
    const actor = await auth.actor(req);
    requireValue(actor.credentialKind === 'session', 'Human session required', 403);
    requireValue(actor.role === 'admin' || actor.scopes.includes('gates:decide'), 'Decision authority required', 403);
    const body = reviewBody.parse(this.c.body(req));
    const result = await store.get('evaluation', this.c.params(req).id, actor);
    requireValue(result?.evaluationType === 'qualification', 'Qualification result not found', 404);
    requireValue(result.runBy !== actor.id, 'The person who ran the tests cannot review their results', 403);
    const revision = await store.get('model-revision', modelRevisionId(result.route, result.revisionVersion), actor);
    requireValue(
      revision?.proposedBy !== actor.id,
      'The proposer of this model revision cannot review its results',
      403,
    );
    const proof = await auth.requireFreshAuth(actor, proofOf(body), purposes.qualificationReview(result.id));
    return store.exclusive(async tx => {
      const existing = (await store.list('evaluation', actor, tx)).find(
        r => r.evaluationType === 'qualification-review' && r.resultId === result.id && r.reviewedBy === actor.id,
      );
      requireValue(!existing, 'You have already reviewed this result', 409);
      const review = {
        id: id(),
        workspace: actor.workspace,
        evaluationType: 'qualification-review',
        meaning: 'results reviewed',
        resultId: result.id,
        resultDigest: jsonDigest(result),
        usecaseId: result.usecaseId,
        testsetId: result.testsetId,
        revisionId: result.revisionId,
        configDigest: result.configDigest,
        verdict: result.verdict,
        reason: body.reason,
        reviewedBy: actor.id,
        freshAuth: proof,
        createdAt: new Date().toISOString(),
      };
      await store.put('evaluation', review, actor, tx);
      await store.event(actor, 'qualification.reviewed', review, result.qualificationRunId, tx);
      return review;
    });
  }
}
