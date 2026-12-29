import { z } from 'zod';
import { randomBytes } from 'node:crypto';
import { Context } from './context.ts';
import { id, digest, requireValue, demoScope } from './store.ts';
import { Usecases } from './usecases.ts';
import { humanOnlyScopes } from './auth.ts';
import { proofFields, proofOf } from './fresh-auth.ts';
import { purposes } from '@pin/core';
import { caseChecks } from './qualification-checks.ts';
import { uploadBody } from './body-limits.ts';
import { jsonDigest } from './manifest-digest.ts';
export async function governanceRoutes(c: Context) {
  const usecases = new Usecases(c);
  await usecases.seed(demoScope);
  usecases.routes();
  new GovernanceRoutes(c).routes();
}

class GovernanceRoutes {
  constructor(private c: Context) {}

  routes() {
    const app = this.c.app;
    app.post('/api/v1/testsets', uploadBody, req => this.createTestset(req));
    app.get('/api/v1/testsets', req => this.listTestsets(req));
    app.post('/api/v1/evaluations', req => this.reviewEvaluation(req));
    app.get('/api/v1/evaluations/aggregate', req => this.aggregateEvaluations(req));
    app.post('/api/v1/delegations', req => this.delegate(req));
    app.delete('/api/v1/delegations/:id', req => this.revokeDelegation(req));
  }

  private async createTestset(req: any) {
    const c = this.c;
    const a = await c.auth.actor(req, 'policy:write');
    const b = z
      .object({
        usecaseId: z.string(),
        name: z.string().min(3),
        cases: z
          .array(
            z.object({
              input: z.string().max(12000),
              expected: z.string().max(12000),
              rubric: z.string().min(3),
              checks: caseChecks.optional(),
            }),
          )
          .min(1)
          .max(30),
        reason: z.string().min(3),
        ...proofFields,
      })
      .parse(c.body(req));
    requireValue(a.credentialKind === 'session', 'Human session required', 403);
    const usecase = await c.store.get('usecase', b.usecaseId, a);
    requireValue(usecase?.workspace === a.workspace, 'Use case not found', 404);
    // Frozen test sets gate approvals and model changes, so freezing one is a confirmed, reasoned act.
    await c.auth.requireFreshAuth(a, proofOf(b), purposes.testsetFreeze(b.usecaseId));
    const { password, proof, ...content } = b;
    const testset = {
      ...content,
      id: id(),
      workspace: a.workspace,
      version: 1,
      digest: jsonDigest(content.cases),
      frozenAt: new Date().toISOString(),
      createdBy: a.id,
    };
    await c.store.transaction(async tx => {
      await c.store.put('testset', testset, a, tx);
      await c.store.event(a, 'testset.frozen', testset, undefined, tx);
    });
    return testset;
  }

  private async listTestsets(req: any) {
    const c = this.c;
    const a = await c.auth.actor(req, 'runs:read');
    return c.store.list('testset', a);
  }

  private async reviewEvaluation(req: any) {
    const c = this.c;
    const a = await c.auth.actor(req, 'gates:decide');
    requireValue(a.credentialKind === 'session', 'Human review required', 403);
    const b = z
      .object({
        runId: z.string(),
        testsetId: z.string(),
        caseIndex: z.number().int().min(0),
        outcome: z.enum(['pass', 'fail', 'needs-review']),
        reason: z.string().min(3),
        ...proofFields,
      })
      .parse(c.body(req));
    const run = await c.store.get('run', b.runId, a),
      testset = await c.store.get('testset', b.testsetId, a);
    requireValue(
      run &&
        testset &&
        run.workspace === a.workspace &&
        testset.workspace === a.workspace &&
        run.reviewers?.includes(a.id) &&
        testset.cases[b.caseIndex],
      'Evaluation scope denied',
      403,
    );
    requireValue(a.id !== run.actorId, 'Self review denied', 403);
    requireValue(
      testset.usecaseId === run.usecaseId &&
        testset.cases[b.caseIndex].input === (run.inferenceInput ?? run.input) &&
        run.status === 'completed' &&
        !!run.output,
      'Evaluation must bind a completed run for this exact frozen input and use case',
      409,
    );
    await c.auth.requireFreshAuth(a, proofOf(b), purposes.evaluationReview(b.runId, b.caseIndex));
    const evaluation = {
      ...b,
      password: undefined,
      proof: undefined,
      id: id(),
      workspace: a.workspace,
      reviewedBy: a.id,
      configHash: run.configHash,
      testsetDigest: testset.digest,
      outputDigest: digest(run.output),
      createdAt: new Date().toISOString(),
    };
    await c.store.transaction(async tx => {
      await c.store.put('evaluation', evaluation, a, tx);
      await c.store.event(a, 'evaluation.reviewed', evaluation, run.id, tx);
    });
    return evaluation;
  }

  private async aggregateEvaluations(req: any) {
    const c = this.c;
    const a = await c.auth.actor(req, 'policy:write');
    // Qualification results are config-bound machine scores, not human review outcomes.
    const records = (await c.store.list('evaluation', a)).filter(r => r.evaluationType !== 'qualification');
    if (new Set(records.map(r => r.reviewedBy)).size < 3) return { suppressed: true, minimumCohort: 3 };
    return {
      suppressed: false,
      counts: {
        pass: records.filter(r => r.outcome === 'pass').length,
        fail: records.filter(r => r.outcome === 'fail').length,
        'needs-review': records.filter(r => r.outcome === 'needs-review').length,
      },
    };
  }

  private async delegate(req: any) {
    const c = this.c;
    const a = await c.auth.actor(req);
    requireValue(a.credentialKind === 'session', 'User session required', 403);
    const b = z
      .object({ clientId: z.string(), scopes: z.array(z.string()).min(1).max(15), purpose: z.string().min(3).max(300) })
      .parse(c.body(req));
    const client = await c.store.get('user', b.clientId, a);
    requireValue(client?.kind === 'api' && client.workspace === a.workspace, 'API client not found', 404);
    requireValue(
      b.scopes.every(s => a.scopes.includes(s) && client.scopes.includes(s) && !humanOnlyScopes.includes(s)),
      'Delegation exceeds user/client scopes',
      403,
    );
    const delegation = {
      id: id(),
      actorId: a.id,
      clientId: client.id,
      workspace: a.workspace,
      scopes: b.scopes,
      purpose: b.purpose,
      expiresAt: Date.now() + 3600000,
      revoked: false,
    };
    const token = randomBytes(32).toString('base64url');
    await c.store.transaction(async tx => {
      await c.store.put('delegation', delegation, a, tx);
      await c.store.put(
        'credential',
        {
          id: digest(token),
          actorId: a.id,
          clientId: client.id,
          delegationId: delegation.id,
          kind: 'delegated-api',
          scopes: b.scopes,
          expiresAt: delegation.expiresAt,
        },
        a,
        tx,
      );
      await c.store.event(a, 'delegation.created', delegation, undefined, tx);
    });
    return { ...delegation, token };
  }

  private async revokeDelegation(req: any) {
    const c = this.c;
    const a = await c.auth.actor(req);
    const d = await c.store.get('delegation', c.params(req).id, a);
    requireValue(d && d.actorId === a.id, 'Delegation not found', 404);
    d.revoked = true;
    await c.store.put('delegation', d, a);
    await c.store.event(a, 'delegation.revoked', { id: d.id });
    return { revoked: true };
  }
}
