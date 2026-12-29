import type { FastifyRequest } from 'fastify';

/**
 * The paths that decide how a request is treated (rate-limit tier, workspace check). The router percent-decodes a
 * path before matching, so `/%61pi/v1/admin/budgets` is the `/api/v1/admin/budgets` route: the matched route's
 * pattern counts, never the raw URL alone. The raw path (without its query) is kept for requests that match no
 * route (404s, the static fallback). A rule that guards a path must apply when any of these paths is guarded.
 */
export function routePaths(req: FastifyRequest) {
  return [req.routeOptions?.url ?? '', req.url.split('?')[0]].filter(Boolean);
}
