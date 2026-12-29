import type { FastifyReply, FastifyRequest } from 'fastify';
import { Context } from './context.ts';
import { requireValue, type RecordData } from './store.ts';
import { openRun } from './access.ts';
import { followRun } from './run-follower.ts';
import { backgroundHeader } from './session-cookie.ts';

const POLL_MS = 250;
const HEARTBEAT_MS = 15_000;
const RECHECK_MS = 5_000;
const MAX_STREAM_MS = 10 * 60_000;
const MAX_STREAMS_PER_CREDENTIAL = 4;

type Raw = FastifyReply['raw'];

export function eventStreamRoutes(c: Context) {
  new EventStreams(c).routes();
}

class EventStreams {
  private open = new Map<string, number>();
  private aborts = new Set<AbortController>();

  constructor(private c: Context) {}

  routes() {
    const { app } = this.c;
    app.addHook('preClose', async () => {
      for (const abort of this.aborts) abort.abort();
    });
    app.get('/api/v1/runs/:id/events/stream', async (req, reply) => {
      // Inspection is logged once here; per-tick rechecks must not re-log it.
      const { actor, run } = await this.c.run(req);
      // Opening the stream is the person's action; the rechecks that follow are the server's own polling and must
      // not hold off the idle lock.
      req.headers[backgroundHeader] = '1';
      const cursor = startCursor(req);
      const credential = String((actor as RecordData).credentialId);
      this.reserve(credential);
      reply.hijack();
      try {
        await this.serve(req, reply, run, cursor);
      } finally {
        this.release(credential);
      }
    });
  }

  private reserve(credential: string) {
    const count = this.open.get(credential) ?? 0;
    requireValue(count < MAX_STREAMS_PER_CREDENTIAL, 'Too many concurrent event streams for this credential', 429);
    this.open.set(credential, count + 1);
  }

  private release(credential: string) {
    const count = (this.open.get(credential) ?? 1) - 1;
    if (count > 0) this.open.set(credential, count);
    else this.open.delete(credential);
  }

  private async serve(req: FastifyRequest, reply: FastifyReply, run: RecordData, start: number) {
    const raw = reply.raw;
    const abort = new AbortController();
    this.aborts.add(abort);
    raw.on('close', () => abort.abort());
    raw.writeHead(200, {
      // Keeps CORS headers that earlier hooks set; hijacked replies skip onSend.
      ...(reply.getHeaders() as Record<string, string>),
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
      Connection: 'keep-alive',
    });
    raw.write('retry: 2000\n\n');
    try {
      await this.follow(req, raw, abort.signal, run, start);
    } catch (error: any) {
      if (!abort.signal.aborted) writeError(raw, error);
    } finally {
      this.aborts.delete(abort);
      if (!raw.writableEnded) raw.end();
    }
  }

  private async follow(req: FastifyRequest, raw: Raw, signal: AbortSignal, run: RecordData, start: number) {
    let lastWrite = Date.now();
    await followRun(this.c, run as { id: string; workspace: string }, start, {
      recheck: () => this.recheck(req, run),
      recheckMs: RECHECK_MS,
      pollMs: POLL_MS,
      maxMs: MAX_STREAM_MS,
      signal,
      onEvents: events => {
        for (const event of events)
          raw.write(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        lastWrite = Date.now();
      },
      onIdle: () => {
        if (Date.now() - lastWrite < HEARTBEAT_MS) return;
        raw.write(': heartbeat\n\n');
        lastWrite = Date.now();
      },
    });
  }

  // The stream's opening read recorded the inspection; each re-check applies the same rule without recording again.
  private async recheck(req: FastifyRequest, run: RecordData) {
    const actor = await this.c.auth.actor(req, 'runs:read');
    await openRun(this.c.store, actor, run.id, { inspect: false });
  }
}

function startCursor(req: FastifyRequest) {
  const header = req.headers['last-event-id'];
  const raw = (Array.isArray(header) ? header[0] : header) ?? (req.query as RecordData).after ?? 0;
  const cursor = Number(raw);
  requireValue(Number.isSafeInteger(cursor) && cursor >= 0, 'Invalid event cursor');
  return cursor;
}

function writeError(raw: Raw, error: any) {
  const status = error.statusCode ?? 500;
  const message = status === 500 ? 'Event stream failed' : error.message;
  if (!raw.writableEnded)
    raw.write(`event: error\ndata: ${JSON.stringify({ error: message, code: 'PIN_' + status })}\n\n`);
}
