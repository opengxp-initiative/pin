import type { Mode, Policy, ResolvedModelRoute } from '@pin/core';
import { requireValue, type Scope, type Store } from './store.ts';
import { listApproved, resolveApproved } from './registry-model.ts';

export type RoutingSource = 'request' | 'workspace-default' | 'fallback';
export interface RoutingDecision {
  route: string;
  source: RoutingSource;
  reason: string;
}

// Routing applies only when a run is created; dispatch always uses the frozen route and never falls back.
// This is the single extension point for a future routing engine.
export async function decideRoute(
  store: Store,
  scope: Scope,
  policy: Policy,
  mode: Mode,
  requested: string | undefined,
  testProvider: boolean,
): Promise<RoutingDecision> {
  if (requested) return { route: requested, source: 'request', reason: 'Route requested explicitly' };
  const configured = policy.defaultModels?.[mode];
  if (configured) {
    // A configured default that was revoked or is no longer permitted rejects creation; no silent substitute.
    const route = await resolveApproved(store, scope, configured);
    requireValue(isEligible(route, policy, testProvider), 'Workspace default model is not permitted by policy', 403);
    return { route: configured, source: 'workspace-default', reason: `Workspace default for ${mode} runs` };
  }
  const fallback = (await eligibleRoutes(store, scope, policy, testProvider))[0];
  requireValue(fallback, 'No approved model route is available for this workspace', 409);
  return {
    route: fallback.route,
    source: 'fallback',
    reason: `No workspace default for ${mode}; first eligible ${fallback.location} route`,
  };
}

// The route a new run of each mode would get now, or null when none can be used.
export async function defaultRoutes(store: Store, scope: Scope, policy: Policy, testProvider: boolean) {
  const eligible = await eligibleRoutes(store, scope, policy, testProvider);
  const result: Record<Mode, string | null> = { chat: null, documents: null, apps: null };
  for (const mode of Object.keys(result) as Mode[]) {
    const configured = policy.defaultModels?.[mode];
    result[mode] = configured
      ? (eligible.find(r => r.route === configured)?.route ?? null)
      : (eligible[0]?.route ?? null);
  }
  return result;
}

/** Routes a private chat may use: eligible company-private routes, then the test route when it is enabled. */
export async function privateRoutes(store: Store, scope: Scope, policy: Policy, testProvider: boolean) {
  return (await eligibleRoutes(store, scope, policy, testProvider)).filter(isPrivateLocation);
}

export const isPrivateLocation = (route: ResolvedModelRoute) =>
  route.location === 'company-private' || route.location === 'test';

/** Approved, policy-listed routes in preference order: company-private, then non-hosted, then hosted. */
async function eligibleRoutes(store: Store, scope: Scope, policy: Policy, testProvider: boolean) {
  const approved = (await listApproved(store, scope)).filter(r => isEligible(r, policy, testProvider));
  const position = (r: ResolvedModelRoute) => policy.models.indexOf(r.route);
  return approved.sort((a, b) => rank(a) - rank(b) || position(a) - position(b));
}

/**
 * The one egress rule (invariant 12): why `route` may not carry traffic under `policy`, or null when it may. Routing,
 * dispatch, qualification, the gateway and every model list ask this; none of them restates it.
 */
export function routeRefusal(route: ResolvedModelRoute, policy: Policy, testProvider: boolean) {
  if (!policy.models.includes(route.route)) return 'Workspace policy does not permit this model route';
  if (policy.localOnly && !servesLocalOnly(route))
    return 'Local-only policy requires an approved company-private, operator-attested route';
  if (route.location === 'test' && !testProvider) return 'Test provider disabled';
  return null;
}

/** A route a local-only workspace may use: company-private and operator-attested. */
export const servesLocalOnly = (route: ResolvedModelRoute) =>
  route.location === 'company-private' && route.trust === 'operator-attested';

/** Refuses with the reason (403) unless the route may carry traffic under the policy. */
export function requireAdmitted(route: ResolvedModelRoute, policy: Policy, testProvider: boolean) {
  const refusal = routeRefusal(route, policy, testProvider);
  requireValue(!refusal, refusal!, 403);
}

export const isEligible = (route: ResolvedModelRoute, policy: Policy, testProvider: boolean) =>
  routeRefusal(route, policy, testProvider) === null;

const rank = (route: ResolvedModelRoute) =>
  route.location === 'company-private' ? 0 : route.location === 'hosted' ? 2 : 1;
