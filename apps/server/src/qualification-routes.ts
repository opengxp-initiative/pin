import { z } from 'zod';
import type { FastifyRequest } from 'fastify';
import { purposes } from '@pin/core';
import type { Context } from './context.ts';
import { requireValue } from './store.ts';
import { routeKey, revisionId as modelRevisionId } from './registry-model.ts';
import { proofFields, proofOf } from './fresh-auth.ts';
import { QualificationRunner } from './qualification-runner.ts';
import { QualificationStatus } from './qualification-status.ts';
import { QualificationPack } from './qualification-pack.ts';
import { QualificationReview } from './qualification-review.ts';
import { QualificationWaiver } from './qualification-waiver.ts';
import { QualificationExport } from './qualification-export.ts';
import { uploadBody } from './body-limits.ts';

const startBody = z
  .object({
    version: z.number().int().min(1),
    route: routeKey,
    routeVersion: z.number().int().min(1),
    reason: z.string().min(3).max(2000),
    ...proofFields,
  })
  .strict();

export async function qualificationRoutes(c: Context) {
  const runner = new QualificationRunner(c);
  await runner.recover();
  new QualificationRoutes(c, runner).routes();
  return runner;
}

class QualificationRoutes {
  private status: QualificationStatus;
  private pack: QualificationPack;

  constructor(
    private c: Context,
    private runner: QualificationRunner,
  ) {
    this.status = new QualificationStatus(c);
    this.pack = new QualificationPack(c);
  }

  routes() {
    const { app, auth } = this.c;
    app.get('/api/v1/usecases/:id/qualification', async req => {
      const actor = await auth.actor(req, 'runs:read');
      return this.status.view(actor, this.c.params(req).id);
    });
    app.post('/api/v1/usecases/:id/qualification/runs', req => this.start(req));
    app.post('/api/v1/qualification-results/:id/review', req => new QualificationReview(this.c).record(req));
    app.post('/api/v1/usecases/:id/qualification/waivers', req => new QualificationWaiver(this.c).record(req));
    app.get('/api/v1/models/change-control', async req => this.status.models(await auth.actor(req, 'runs:read')));
    app.get('/api/v1/usecases/:id/qualification-pack', async req => {
      const actor = await auth.actor(req, 'evidence:read');
      return this.pack.export(actor, this.c.params(req).id);
    });
    app.get('/api/v1/usecases/:id/qualification-export', async req => {
      const actor = await auth.actor(req, 'evidence:read');
      return new QualificationExport(this.c).export(actor, this.c.params(req).id);
    });
    app.post('/api/v1/qualification-packs/verify', uploadBody, async req => {
      const actor = await auth.actor(req, 'evidence:read');
      return this.pack.verify(actor, this.c.body(req).bundle);
    });
  }

  /** A qualification result can unlock approvals, so starting one is a reasoned, freshly authenticated act. */
  private async start(req: FastifyRequest) {
    const { auth } = this.c;
    const actor = await auth.actor(req);
    requireValue(actor.credentialKind === 'session', 'Human session required', 403);
    requireValue(
      actor.scopes.includes('policy:write') || actor.scopes.includes('gates:decide'),
      'Qualification authority required',
      403,
    );
    const { password, proof, ...request } = startBody.parse(this.c.body(req));
    const usecaseId = this.c.params(req).id;
    const purpose = purposes.qualificationRun(usecaseId, modelRevisionId(request.route, request.routeVersion));
    await auth.requireFreshAuth(actor, proofOf({ password, proof }), purpose);
    return this.runner.start(actor, usecaseId, request);
  }
}
