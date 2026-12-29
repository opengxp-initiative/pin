import type { FastifyInstance, FastifyRequest } from 'fastify';
import { presentedToken } from './session-cookie.ts';
import { digest, type Store } from './store.ts';
import { routePaths } from './request-paths.ts';

/**
 * The web client names the workspace a tab shows in `X-Pin-Workspace`. Tabs share one cookie session, so after
 * another tab switched workspace this tab would act on a workspace it does not show; such a request is refused
 * with 409 `PIN_WORKSPACE_MISMATCH` before its handler runs. Requests without the header (desktop app, API
 * clients) are unaffected, and so are sign-in and the calls a tab uses to learn where its session now is.
 */
export const workspaceHeader = 'x-pin-workspace';

export function installWorkspaceHeader(app: FastifyInstance, store: Store) {
  app.addHook('preHandler', async req => {
    const named = req.headers[workspaceHeader];
    if (named === undefined || exempt(req)) return;
    const { token } = presentedToken(req);
    // Without a valid credential the route itself answers 401.
    const found = token ? await store.locate('credential', digest(token)) : undefined;
    if (!found || found.scope.workspace === named) return;
    throw Object.assign(
      new Error(
        "This tab works in another workspace than your session is now in; switch back to it, or continue in the session's workspace",
      ),
      { statusCode: 409, pinCode: 'PIN_WORKSPACE_MISMATCH' },
    );
  });
}

/** Exempt only when no path the request may be routed by (`routePaths`) is a checked one. */
const exempt = (req: FastifyRequest) => !routePaths(req).some(path => checked(req.method, path));

function checked(method: string, path: string) {
  if (!path.startsWith('/api/v1/') || path.startsWith('/api/v1/auth/')) return false;
  return !(method === 'GET' && (path === '/api/v1/me' || path === '/api/v1/me/workspaces'));
}
