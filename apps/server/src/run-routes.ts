import { conversationRuns } from './run-queries.ts';
import { z } from 'zod';
import { Context } from './context.ts';
import { requireValue } from './store.ts';
import { RunCreation } from './run-create.ts';
import { adminWriter } from './admin-guard.ts';
import { PrivateChats } from './private-chat.ts';
import { isActiveRun } from '@pin/core';
import type { RunLifecycle } from './run-lifecycle.ts';

/** HTTP routes for runs. Every status change goes through the run lifecycle. */
export class RunRoutes {
  private creation: RunCreation;
  private privateChats: PrivateChats;

  constructor(
    private c: Context,
    private runs: RunLifecycle,
  ) {
    this.privateChats = new PrivateChats(c);
    this.creation = new RunCreation(c);
  }

  routes() {
    const app = this.c.app;
    app.post('/api/v1/runs', req => this.create(req));
    app.post('/api/v1/runs/:id/infer', req => this.infer(req));
    app.get('/api/v1/runs/:id', req => this.detail(req));
    app.get('/api/v1/runs/:id/events', req => this.events(req));
    app.post('/api/v1/runs/:id/cancel', req => this.cancel(req));
    app.post('/api/v1/runs/:id/resume', req => this.resume(req));
    app.post('/api/v1/admin/runs/:id/cancel', req => this.emergencyStop(req));
    app.post('/api/v1/private-chats/:id/end', req => this.endPrivate(req));
  }

  private async create(req: any) {
    const c = this.c;
    const a = await c.auth.actor(req, 'runs:write');
    const run = await this.creation.create(a, c.body(req));
    this.runs.start(run, a);
    return run;
  }

  private async infer(req: any) {
    const c = this.c;
    // Owner only: an assigned reviewer must not spend budget on, or steer, a run they will review.
    const { actor, run } = await c.ownRun(req, 'runs:write');
    requireValue(run.mode !== 'chat', 'Only controlled run owner may dispatch inference', 403);
    const input = z.string().min(1).max(3000).parse(c.body(req).input);
    return this.runs.infer(actor, run, input);
  }

  private async detail(req: any) {
    const c = this.c;
    const { actor, run } = await c.run(req);
    const events = await c.store.events(actor.workspace, run.id);
    const resume = await this.runs.resumeCheck(actor, run, events);
    return {
      run,
      sources: (await c.store.list('source', actor)).filter(s => s.runId === run.id),
      proposals: (await c.store.list('proposal', actor)).filter(s => s.runId === run.id),
      events,
      ...(resume && { resume }),
    };
  }

  /** The owner runs an interrupted run again, only when everything it started is replay-safe (run-resume.ts). */
  private async resume(req: any) {
    const { actor, run } = await this.c.ownRun(req, 'runs:write');
    return this.runs.resume(actor, run);
  }

  private async events(req: any) {
    const c = this.c;
    const { actor, run } = await c.run(req);
    const after = Number((req.query as any).after ?? 0);
    requireValue(Number.isSafeInteger(after) && after >= 0, 'Invalid event cursor');
    return c.store.events(actor.workspace, run.id, after, undefined, 500);
  }

  /** The owner cancels their own run. A reviewer may not: stopping a run under review is not a review decision. */
  private async cancel(req: any) {
    const { actor, run } = await this.c.ownRun(req, 'runs:write');
    return this.runs.cancel(actor, run.id, {});
  }

  /**
   * An administrator's emergency stop of anyone's run in their workspace, with reason and fresh authentication.
   * It answers with the status only: stopping a run is not a right to read it (invariant 9 for chats).
   */
  private async emergencyStop(req: any) {
    const c = this.c;
    const { actor, body } = await adminWriter(c, req, {});
    const run = await c.store.get('run', c.params(req).id, actor);
    requireValue(run && run.workspace === actor.workspace, 'Run not found', 404);
    await this.runs.cancel(actor, run.id, { emergencyStop: true, ownerId: run.actorId, reason: body.reason });
    return { id: run.id, status: 'cancelled' };
  }

  /** The owner ends a private chat: its active runs are cancelled, then its key is destroyed (content erased). */
  private async endPrivate(req: any) {
    const c = this.c;
    const actor = await c.auth.actor(req, 'runs:write');
    const conversation = await this.privateChats.own(actor, c.params(req).id);
    const active = (await conversationRuns(c.store, actor, conversation.id)).filter(isActiveRun);
    // A run that finished in the meantime is already terminal; erasure goes ahead either way.
    await this.runs.cancelAll(
      actor,
      active.map(r => r.id),
      { reason: 'private-chat-ended' },
      3000,
    );
    return {
      conversationId: conversation.id,
      ...(await this.privateChats.erase(actor, conversation.id, 'private-chat-ended')),
    };
  }
}
