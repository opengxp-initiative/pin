import { isIdempotentWrite } from '@pin/core';
import pg from 'pg';
import { Context } from './context.ts';
import { digest, requireValue, type Actor, type RecordData, type Scope } from './store.ts';
import { withoutProof } from './fresh-auth.ts';

const REPLAYED_CLIENT_ERRORS = new Set([409, 410, 412]);

export function idempotency(c: Context) {
  new Idempotency(c).install();
}

class Idempotency {
  // Its own small pool: a request holds its idempotency lock while its handler uses the store's pool.
  private locks: pg.Pool;

  constructor(private c: Context) {
    this.locks = new pg.Pool({
      connectionString: c.store.url,
      max: Math.min(4, Math.ceil((c.config.dbPoolMax ?? 8) / 2)),
    });
    this.locks.on('error', err => this.c.app.log.warn({ err }, 'idle database connection lost'));
  }

  install() {
    const app = this.c.app;
    app.addHook('onClose', async () => {
      await this.locks.end();
    });
    app.addHook('onRoute', options => {
      const methods = Array.isArray(options.method) ? options.method : [options.method];
      if (!methods.some(method => isIdempotentWrite(method, options.url))) return;
      const original = options.handler;
      const self = this;
      options.handler = async function (req, reply) {
        const header = req.headers['idempotency-key'];
        if (!header) return original.call(this, req, reply);
        requireValue(
          typeof header === 'string' && header.length >= 8 && header.length <= 100,
          'Invalid Idempotency-Key',
        );
        return self.guarded(() => original.call(this, req, reply), req, reply, header);
      };
    });
  }

  // One admission per key: a Postgres advisory lock serialises the check-and-admit across processes. It is released
  // before the handler runs, so slow handlers cannot hold the small lock pool; a concurrent retry sees 'pending'.
  private async guarded(original: () => unknown, req: any, reply: any, header: string) {
    const c = this.c;
    const actor = await c.auth.actor(req);
    const key = digest(actor.id + '\n' + actor.workspace + '\n' + req.method + '\n' + req.url + '\n' + header);
    const fingerprint = bodyFingerprint(header, req.body);
    const lock = BigInt('0x' + key.slice(0, 15)).toString();
    const client = await this.locks.connect();
    let prior: RecordData | undefined, record: RecordData | undefined;
    try {
      await client.query('SELECT pg_advisory_lock($1)', [lock]);
      prior = await c.store.get('idempotency', key, actor);
      // A refused request left nothing to protect: the key admits the client's corrected request.
      if (prior?.status === 'retryable') prior = undefined;
      if (!prior) record = await this.admit(actor, req, key, fingerprint);
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [lock]);
      client.release();
    }
    if (prior) return this.replay(prior, fingerprint, reply);
    return this.execute(original, record!, req, reply, actor);
  }

  private replay(prior: RecordData, fingerprint: string, reply: any) {
    requireValue(prior.fingerprint === fingerprint, 'Idempotency key already binds different content', 409);
    requireValue(
      prior.status === 'completed',
      'Prior request is still running or its outcome is uncertain; inspect the retained run/command before retry',
      409,
    );
    reply.code(prior.statusCode);
    return prior.result;
  }

  private async admit(actor: Actor, req: any, key: string, fingerprint: string) {
    const c = this.c;
    const record = {
      id: key,
      workspace: actor.workspace,
      actorId: actor.id,
      operation: req.method + ' ' + req.url,
      fingerprint,
      status: 'pending',
    };
    await c.store.transaction(async tx => {
      await c.store.put('idempotency', record, actor, tx);
      await c.store.event(
        actor,
        'request.admitted',
        { operation: record.operation, requestId: req.id, fingerprint },
        undefined,
        tx,
      );
    });
    return record;
  }

  private async execute(original: () => unknown, record: RecordData, req: any, reply: any, actor: Actor) {
    const c = this.c;
    let result;
    try {
      result = await original();
    } catch (error) {
      await this.recordClientError(error, record, req.id, actor);
      throw error;
    }
    await c.store.put('idempotency', { ...record, status: 'completed', statusCode: reply.statusCode, result }, actor);
    return result;
  }

  /**
   * Conflicts replay: the same request would meet the same state. Every other 4xx (validation, authentication,
   * authority, not found, rate limit, budget) frees the key for a corrected retry. 5xx and unknown failures stay
   * pending (uncertain), so a retry cannot run the operation twice.
   */
  private async recordClientError(error: any, record: RecordData, requestId: string, scope: Scope) {
    const status = error?.name === 'ZodError' ? 400 : error?.statusCode;
    if (!Number.isInteger(status) || status < 400 || status > 499) return;
    if (!REPLAYED_CLIENT_ERRORS.has(status))
      return this.c.store.put('idempotency', { ...record, status: 'retryable', statusCode: status }, scope);
    const result = { error: error.message, code: 'PIN_' + status, requestId };
    await this.c.store.put('idempotency', { ...record, status: 'completed', statusCode: status, result }, scope);
  }
}

/**
 * The fingerprint is written to the Trail. Credentials (`password`, `proof`) are left out, and it is keyed by the
 * client's random Idempotency-Key (kept only as part of a digest), so it is no offline-guessable hash of the body.
 */
export function bodyFingerprint(header: string, body: unknown) {
  const fields = body && typeof body === 'object' && !Array.isArray(body) ? withoutProof(body as RecordData) : body;
  return digest(header + '\n' + JSON.stringify(fields ?? null));
}
