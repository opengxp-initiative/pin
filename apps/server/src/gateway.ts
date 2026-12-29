import { z } from 'zod';
import { Context } from './context.ts';
import { requireValue, type Actor, type RecordData } from './store.ts';
import { isEligible } from './model-routing.ts';
import { listApproved } from './registry-model.ts';
import { ModelRegistry } from './registry.ts';
import { RunCreation, runInputMaxChars } from './run-create.ts';
import { limitBounds } from '@pin/runtime-pi';
import { followRun } from './run-follower.ts';
import type { RunLifecycle } from './run-lifecycle.ts';
export function gatewayRoutes(c: Context, runs: RunLifecycle) {
  new ModelRegistry(c).routes();
  new GatewayRoutes(c, runs).routes();
}

const chatBody = z
  .object({
    model: z.string(),
    messages: z
      .array(z.object({ role: z.enum(['user', 'assistant', 'system']), content: z.string().max(runInputMaxChars) }))
      .min(1)
      .max(30),
    stream: z.boolean().default(false),
    // Lowers the route's approved output cap for this call; a higher value is clamped, never honoured.
    max_tokens: z.number().int().min(1).max(limitBounds.maxOutputTokens.max).optional(),
  })
  .strict();
type ChatBody = z.infer<typeof chatBody>;

class GatewayRoutes {
  constructor(
    private c: Context,
    private runs: RunLifecycle,
  ) {}

  routes() {
    const app = this.c.app;
    app.get('/v1/models', req => this.models(req));
    app.post('/v1/chat/completions', (req, reply) => this.chat(req, reply));
  }

  private async models(req: any) {
    const c = this.c;
    const actor = await c.auth.actor(req, 'runs:read');
    const data = (await allowedRoutes(c, actor)).map(r => ({
      id: r.modelId,
      object: 'model',
      owned_by: r.location,
      pinRoute: r.route,
      provenance: r.provenance,
    }));
    return {
      object: 'list',
      data,
      coverage: 'Intercepted inference only; independent client tools and actions are outside Pin coverage.',
    };
  }

  private async chat(req: any, reply: any) {
    const c = this.c;
    const actor = await c.auth.actor(req, 'runs:write');
    const b = chatBody.parse(c.body(req));
    const run = await this.admit(actor, b);
    if (b.stream) {
      reply.hijack();
      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no',
      });
    }
    return this.follow(req, reply, b, run);
  }

  // Creates and starts an ordinary governed chat run, so the same admission, screening, budget and Trail apply.
  private async admit(actor: Actor, b: ChatBody) {
    const c = this.c;
    const matches = (await allowedRoutes(c, actor)).filter(r => r.modelId === b.model);
    requireValue(matches.length > 0, 'Model is not registered', 403);
    requireValue(matches.length === 1, 'Model identifier maps to several approved routes', 409);
    const route = matches[0].route;
    const input = b.messages.map(m => `${m.role}: ${m.content}`).join('\n');
    requireValue(input.length <= runInputMaxChars, 'Gateway context exceeds bound', 413);
    const body = { mode: 'chat', model: route, preset: 'general', input, maxOutputTokens: b.max_tokens };
    const run = await new RunCreation(c).create(actor, body);
    this.runs.start(run, actor, 'gateway-run');
    return run;
  }

  private async follow(req: any, reply: any, b: ChatBody, run: any) {
    if (!b.stream) return this.poll(req, reply, b, run);
    try {
      await this.poll(req, reply, b, run);
    } catch (error: any) {
      // The reply is hijacked: nothing else ends it, and a thrown error would leave the connection open.
      const status = error?.statusCode ?? 500;
      const message = status >= 500 ? 'Stream failed; the run remains inspectable through Pin API' : error.message;
      if (!reply.raw.destroyed) reply.raw.write(`data: ${JSON.stringify({ error: message })}\n\ndata: [DONE]\n\n`);
    } finally {
      if (!reply.raw.writableEnded) reply.raw.end();
    }
  }

  private async poll(req: any, reply: any, b: ChatBody, run: any) {
    const chunk = (body: object) =>
      reply.raw.write(`data: ${JSON.stringify({ id: run.id, object: 'chat.completion.chunk', ...body })}\n\n`);
    const closed = new AbortController();
    if (b.stream) reply.raw.on('close', () => closed.abort());
    // Read in process: polling the run routes would count every tick against the caller's rate limit.
    const ended = await followRun(this.c, run, 0, {
      recheck: () => this.recheck(req, run),
      pollMs: 100,
      maxMs: 70_000,
      signal: closed.signal,
      onEvents: events => {
        if (!b.stream) return;
        for (const event of events.filter(e => e.type === 'text_delta'))
          chunk({ choices: [{ index: 0, delta: { content: (event.data as any).delta }, finish_reason: null }] });
      },
    });
    if (b.stream && closed.signal.aborted) return;
    if (!ended) {
      if (b.stream) return void reply.raw.write('data: {"error":"Run remains inspectable through Pin API"}\n\n');
      reply.code(504);
      return { error: 'Run remains inspectable through Pin API', runId: run.id };
    }
    if (b.stream) {
      const finish = ended.status === 'completed' ? 'stop' : 'error';
      chunk({ choices: [{ index: 0, delta: {}, finish_reason: finish }], pinStatus: ended.status });
      return void reply.raw.write('data: [DONE]\n\n');
    }
    requireValue(ended.status === 'completed', ended.error ?? 'Inference did not complete', 502);
    return {
      id: run.id,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: b.model,
      choices: [{ index: 0, message: { role: 'assistant', content: ended.output }, finish_reason: 'stop' }],
      pin: { runId: run.id, configHash: ended.configHash, coverage: 'Intercepted model request only' },
    };
  }

  /**
   * Checked on every read: the caller's session is still valid and the run is still theirs. The gateway serves
   * only the run it created for this caller, so a reviewer's access to it does not count here.
   */
  private async recheck(req: any, run: RecordData) {
    let reader: Actor;
    try {
      reader = await this.c.auth.actor(req, 'runs:read');
    } catch (error: any) {
      // A lost session ends the stream as revoked; anything else (a database outage) stays an error.
      if (![401, 403].includes(error.statusCode)) throw error;
      throw Object.assign(new Error('Access revoked during stream'), { statusCode: 403 });
    }
    requireValue(reader.workspace === run.workspace && reader.id === run.actorId, 'Access revoked during stream', 403);
  }
}

/** Approved Registry routes that policy permits, except the synthetic test route, which the gateway never serves. */
async function allowedRoutes(c: Context, actor: Actor) {
  const policy = await c.auth.policy(actor);
  return (await listApproved(c.store, actor)).filter(
    r => r.location !== 'test' && isEligible(r, policy, c.config.testProvider),
  );
}
