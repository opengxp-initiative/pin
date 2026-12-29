import type { Config } from './config.ts';
import rateLimit from '@fastify/rate-limit';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { digest } from './store.ts';
import { presentedToken } from './session-cookie.ts';
import { routePaths } from './request-paths.ts';

/**
 * HTTP rate limiting shared by every app replica: counters live in the UNLOGGED `rate_limits` table and the
 * database clock decides when a window ends. Three tiers, all per minute and all configurable:
 *  - sign-in (login, OIDC, step-up): per client address, strict, because these accept guessable secrets;
 *  - SCIM: per credential, stricter than the default because it is machine traffic that can be batched;
 *  - everything else under /api/v1 and /v1: per credential (or address when unauthenticated),
 *    plus a per-address ceiling so rotating invalid tokens does not escape the credential tier.
 * Behind a reverse proxy set PIN_TRUST_PROXY, or every caller shares the proxy's address.
 */
type Tier = 'auth' | 'scim' | 'api';

const WINDOW_MS = 60_000;

const isApiPath = (url: string) => /^\/((api\/)?v1\/|scim\/v2\/|mcp(\?|$))/.test(url);
const tierOfPath = (url: string): Tier =>
  /^\/api\/v1\/auth\/(login|token|revoke|oidc\/|step-up\/|handoff)/.test(url)
    ? 'auth'
    : /^\/scim\/v2\//.test(url)
      ? 'scim'
      : 'api';

// Decided on the matched route as well as the raw path (`routePaths`), so `/%61pi/v1/auth/login` is the login route.
const isApi = (req: FastifyRequest) => routePaths(req).some(isApiPath);
const tierOf = (req: FastifyRequest): Tier => {
  const tiers = routePaths(req).filter(isApiPath).map(tierOfPath);
  return tiers.includes('auth') ? 'auth' : tiers.includes('scim') ? 'scim' : 'api';
};

// Bearer for SDK, desktop and SCIM; the httpOnly session cookie for the browser.
const credentialOf = (req: FastifyRequest) => presentedToken(req).token;

/**
 * Fastify `trustProxy` from PIN_TRUST_PROXY: a hop count ('1' = one reverse proxy that appends X-Forwarded-For) or a
 * comma-separated list of proxy addresses or CIDRs. Never `true`: trusting every hop takes the leftmost
 * X-Forwarded-For entry, which the client writes itself, so it could choose its own sign-in rate-limit key.
 */
export function proxyTrust(value: string | undefined): ((address: string, hop: number) => boolean) | string[] | false {
  const setting = value?.trim();
  if (!setting) return false;
  if (/^\d+$/.test(setting)) {
    const hops = Number(setting);
    // Hop 0 is the socket peer; trusting `hops` of them yields the address the outermost proxy saw.
    return hops > 0 && ((_address: string, hop: number) => hop < hops);
  }
  return setting
    .split(',')
    .map(entry => entry.trim())
    .filter(Boolean);
}

/** Fixed windows in Postgres. One statement per hit, so concurrent replicas cannot lose increments. */
export class PgRateStore {
  private hits = 0;
  constructor(private pool: pg.Pool) {}

  async hit(key: string, windowMs: number) {
    const { rows } = await this.pool.query(
      `INSERT INTO rate_limits AS r (key_digest, window_start_ms, hits)
       VALUES ($1, pin_now_ms(), 1)
       ON CONFLICT (key_digest) DO UPDATE SET
         hits = CASE WHEN r.window_start_ms + $2 <= pin_now_ms() THEN 1 ELSE r.hits + 1 END,
         window_start_ms = CASE WHEN r.window_start_ms + $2 <= pin_now_ms() THEN pin_now_ms() ELSE r.window_start_ms END
       RETURNING hits, window_start_ms + $2 - pin_now_ms() AS ttl`,
      [digest(key), windowMs],
    );
    if (++this.hits % 500 === 0) void this.prune();
    return { current: Number(rows[0].hits), ttl: Math.max(0, Number(rows[0].ttl)) };
  }

  /** Hits in the key's current window, without counting one; 0 when the window has ended. */
  async peek(key: string, windowMs: number) {
    const { rows } = await this.pool.query(
      `SELECT hits FROM rate_limits WHERE key_digest=$1 AND window_start_ms + $2 > pin_now_ms()`,
      [digest(key), windowMs],
    );
    return Number(rows[0]?.hits ?? 0);
  }

  /** Expired windows are dead weight; a stale row would be reset on its next hit anyway. */
  private prune() {
    return this.pool
      .query('DELETE FROM rate_limits WHERE window_start_ms < pin_now_ms() - 3600000')
      .catch(() => undefined);
  }
}

/** Adapts the store to the @fastify/rate-limit store contract. */
function storeClass(store: PgRateStore) {
  return class {
    incr(key: string, cb: (err: Error | null, res?: { current: number; ttl: number }) => void, windowMs: number) {
      store.hit(key, windowMs).then(
        res => cb(null, res),
        err => cb(err),
      );
    }
    child() {
      return this;
    }
  };
}

/** Per-minute limits per tier, and per address across tiers (config.ts `rateLimits`). Tests may lower one at runtime. */
export async function installRateLimits(app: FastifyInstance, pool: pg.Pool, limits: Config['rateLimits']) {
  const store = new PgRateStore(pool);
  await app.register(rateLimit, {
    global: true,
    hook: 'onRequest',
    timeWindow: WINDOW_MS,
    store: storeClass(store) as any,
    // A database fault must not take every route down with it; the per-request error is already logged.
    skipOnError: true,
    allowList: (req: FastifyRequest) => !isApi(req),
    max: (req: FastifyRequest) => limits[tierOf(req)],
    keyGenerator: (req: FastifyRequest) => {
      const tier = tierOf(req);
      const credential = credentialOf(req);
      return tier === 'auth' || !credential ? `${tier}:ip:${req.ip}` : `${tier}:cred:${digest(credential)}`;
    },
    errorResponseBuilder: (_req: FastifyRequest, ctx: { after: string; statusCode: number }) =>
      Object.assign(new Error(`Too many requests; retry in ${ctx.after}`), { statusCode: ctx.statusCode }),
  });
  // The plugin only guards declared routes; unknown paths are where scanners and token guessers land.
  app.setNotFoundHandler({ preHandler: app.rateLimit() }, (req, reply) => {
    reply.code(404).send({ error: 'Not found', code: 'PIN_404', requestId: req.id });
  });
  app.addHook('onRequest', async (req, reply) => {
    if (!isApi(req) || tierOf(req) === 'auth') return;
    const { current, ttl } = await store.hit(`ip:${req.ip}`, WINDOW_MS).catch(() => ({ current: 0, ttl: 0 }));
    if (current <= limits.ip) return;
    reply.header('retry-after', Math.ceil(ttl / 1000));
    throw Object.assign(new Error('Too many requests from this address'), { statusCode: 429 });
  });
}
