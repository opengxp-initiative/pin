import helmet from '@fastify/helmet';
import type { FastifyInstance } from 'fastify';

/**
 * Security headers for the API and the built web app. The Vite build has one module script and external CSS, so
 * scripts need no inline allowance; style-src keeps 'unsafe-inline' only because React sets style attributes.
 * The Tauri webview serves its own HTML under its own CSP (tauri.conf.json) and reaches this server by fetch,
 * which these headers do not restrict.
 */
export async function installSecurityHeaders(app: FastifyInstance, hsts: boolean) {
  await app.register(helmet, {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        'default-src': ["'self'"],
        'script-src': ["'self'"],
        'style-src': ["'self'", "'unsafe-inline'"],
        'img-src': ["'self'", 'data:'],
        'font-src': ["'self'"],
        'connect-src': ["'self'"],
        'object-src': ["'none'"],
        'base-uri': ["'self'"],
        'form-action': ["'self'"],
        'frame-ancestors': ["'none'"],
      },
    },
    // Only meaningful over TLS; browsers ignore it on plain HTTP, but a private HTTP preview should not pin itself.
    strictTransportSecurity: hsts ? { maxAge: 31536000, includeSubDomains: true } : false,
    referrerPolicy: { policy: 'no-referrer' },
    frameguard: { action: 'deny' },
    // The OIDC popup flow keeps window.opener across the identity provider.
    crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
    crossOriginResourcePolicy: { policy: 'same-origin' },
  });
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('Cache-Control', 'no-store');
    return payload;
  });
}
