import type { FastifyReply, FastifyRequest } from 'fastify';
import { requireValue } from './store.ts';

/**
 * The browser keeps its session in an HttpOnly cookie that script cannot read; SDK, desktop and tests send a
 * bearer token instead. A request carrying both is a bearer request.
 *
 * CSRF model for cookie requests that change state: SameSite=Strict keeps cross-site requests from carrying the
 * cookie at all; on top of that the request must carry `X-Pin-CSRF: 1` (a custom header no form or simple request
 * can send cross-origin without a CORS preflight, which only listed origins pass) and an `Origin` that is this
 * service or a configured client origin. This needs no token state on the server or in the page.
 */
export const sessionCookie = 'pin_session';
export const csrfHeader = 'x-pin-csrf';
/** A browser sign-in asks for the cookie with this header; without it the token is returned as before. */
export const sessionModeHeader = 'x-pin-session';
/** Requests the client makes on its own (polling) carry this so they do not count as human activity. */
export const backgroundHeader = 'x-pin-background';

const unsafe = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export type Presented = { token?: string; via: 'bearer' | 'cookie' };

export function presentedToken(req: FastifyRequest): Presented {
  const bearer = req.headers.authorization?.replace(/^Bearer /, '');
  if (bearer) return { token: bearer, via: 'bearer' };
  return { token: readCookie(req, sessionCookie), via: 'cookie' };
}

/** Refuses a state-changing cookie request that lacks the CSRF header or comes from a foreign origin. */
export function requireCsrf(req: FastifyRequest) {
  if (!unsafe.has(req.method.toUpperCase())) return;
  requireValue(req.headers[csrfHeader] === '1', 'Cross-site request refused', 403);
  const origin = req.headers.origin;
  requireValue(typeof origin === 'string' && trustedOrigin(req, origin), 'Cross-site request refused', 403);
}

type Started = { token: string; session: { expiresAt: string } } & Record<string, unknown>;

/**
 * Hands a new session to the client. A browser that asked for the cookie gets it and never sees the token;
 * the same CSRF rule applies, so another site cannot sign a browser in to an account of its choosing.
 */
export function deliverSession(req: FastifyRequest, reply: FastifyReply, started: Started) {
  if (req.headers[sessionModeHeader] !== 'cookie') return started;
  requireCsrf(req);
  const { token, ...rest } = started;
  const maxAge = Math.max(0, Math.floor((Date.parse(started.session.expiresAt) - Date.now()) / 1000));
  reply.header('Set-Cookie', cookie(req, token, maxAge));
  return { ...rest, session: { ...started.session, transport: 'cookie' } };
}

export function clearSessionCookie(req: FastifyRequest, reply: FastifyReply) {
  reply.header('Set-Cookie', cookie(req, '', 0));
}

function cookie(req: FastifyRequest, value: string, maxAge: number) {
  const parts = [`${sessionCookie}=${value}`, 'Path=/api', 'HttpOnly', 'SameSite=Strict', `Max-Age=${maxAge}`];
  if (usesTls(req)) parts.push('Secure');
  return parts.join('; ');
}

function usesTls(req: FastifyRequest) {
  return req.protocol === 'https' || (req.server.config.publicUrl ?? '').startsWith('https:');
}

/** Same host as the request, the configured public URL, or a configured client origin (the Vite dev server). */
function trustedOrigin(req: FastifyRequest, origin: string) {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (sameHost(parsed, req.headers.host)) return true;
  const { publicUrl, corsOrigins } = req.server.config;
  const allowed = [publicUrl, ...(corsOrigins ?? [])].filter(Boolean);
  return allowed.some(value => {
    try {
      return new URL(value!).origin === parsed.origin;
    } catch {
      return false;
    }
  });
}

/** Compares through URL parsing so `host:80` and `host` (default port) are the same. */
function sameHost(origin: URL, host: string | undefined) {
  try {
    return Boolean(host) && new URL(`${origin.protocol}//${host}`).host === origin.host;
  } catch {
    return false;
  }
}

function readCookie(req: FastifyRequest, name: string) {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim() || undefined;
  }
  return undefined;
}
