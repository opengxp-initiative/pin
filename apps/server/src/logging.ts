import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from 'fastify';
import type { Writable } from 'node:stream';

/**
 * Operational logging. Logs are not the Trail: they carry no content, no names and no emails, only
 * pseudonymous ids, route patterns and timings. Request and response bodies and query strings are never logged.
 */

// Defence in depth: nothing logs these fields today, but a future `log.info({ ...value })` must not leak them.
// Not `code` or `state`: the error serializer needs `err.code`, and the OIDC code/state travel only in query strings,
// which are never logged.
const secretKeys = ['password', 'proof', 'ticket', 'token', 'secret', 'apiKey', 'scimToken', 'verifier'];
const redact = {
  paths: [
    'req.headers.authorization',
    'req.headers.cookie',
    'res.headers["set-cookie"]',
    'headers.authorization',
    'headers.cookie',
    'body',
    'req.body',
    'res.body',
    'query',
    'req.query',
    ...secretKeys.flatMap(key => [key, `*.${key}`]),
  ],
  censor: '[redacted]',
};

export function loggerOptions(stream?: Writable, level = 'info') {
  return {
    level,
    base: { service: 'pin' },
    timestamp: () => `,"time":"${new Date().toISOString()}"`,
    formatters: { level: (label: string) => ({ level: label }) },
    redact,
    serializers: {
      // Fastify's default serializers would log the raw URL (ids, OIDC code/state) and the peer address.
      req: (req: FastifyRequest) => ({ method: req.method, route: routeOf(req) }),
      err: (err: Error & { code?: string; statusCode?: number }) => ({
        type: err.name,
        message: err.message,
        code: err.code,
        statusCode: err.statusCode,
        stack: err.stack ?? '',
      }),
    },
    ...(stream ? { stream } : {}),
  };
}

const routeOf = (req: FastifyRequest) => req.routeOptions?.url ?? 'unmatched';

const actors = new WeakMap<FastifyRequest, { workspace?: string; actor?: string }>();

/** Called by authentication so the access line can name who acted; ids only. */
export function noteActor(req: FastifyRequest, actor: { id?: string; workspace?: string }) {
  actors.set(req, { workspace: actor.workspace, actor: actor.id });
}

/** One line per request, written when the response is done. */
export function requestLogging(app: FastifyInstance) {
  app.addHook('onResponse', async (req, reply) => {
    const who = actors.get(req);
    const level = req.url.startsWith('/health') ? 'debug' : 'info';
    req.log[level](
      {
        method: req.method,
        route: routeOf(req),
        status: reply.statusCode,
        durationMs: Math.round(reply.elapsedTime * 10) / 10,
        workspace: who?.workspace,
        actor: who?.actor,
      },
      'request completed',
    );
  });
}

let root: FastifyBaseLogger | undefined;
/** For code that runs outside a request and has no Context, such as registry seeding. */
export const setRootLogger = (log: FastifyBaseLogger) => void (root = log);
export const rootLogger = () => root;

/** Background task failures are logged with the stack but never with the payload the worker was handling. */
export function logWorkerError(log: FastifyBaseLogger, worker: string, err: unknown) {
  log.error({ worker, err }, 'background task failed');
}
