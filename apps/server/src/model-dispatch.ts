import type { ResolvedModelRoute } from '@pin/core';
import type { EngineCallbacks, EngineInput } from '@pin/runtime-pi';
import type { Context } from './context.ts';
import type { Purpose } from './budget.ts';
import { readCredential } from './credentials.ts';
import { gatewayBase } from './egress-gateway.ts';
import { requireValue, type Actor } from './store.ts';

export interface DispatchOptions {
  runId: string;
  /** The output cap frozen for this run; every attempt must be priced for it and its ticket carries it. */
  outputCap: number;
  purpose?: Purpose;
  /**
   * The caller's own checks before every attempt (current authority, still holding the run, the instance lease).
   * They run first; nothing is reserved or ticketed when they throw.
   */
  authorize: () => Promise<void>;
}

/**
 * How model calls leave this server, for runs and qualification cases alike. The engine target is either the route
 * endpoint with the provider key (read per use, only for its bound hosts; invariant 8) or the egress gateway, which
 * then holds the key (invariant 12). A hosted endpoint dispatched directly has its host checked again now, and the
 * engine's sockets connect only to checked addresses. Every attempt is admitted in one order: the caller's checks, the invariant-11
 * bound (the reservation prices the full frozen output cap), the budget meter (reserve for paid routes, record for
 * free ones), then the signed admission ticket without which the engine sends nothing. Settlement feeds telemetry
 * and the meter.
 */
export async function modelDispatch(c: Context, actor: Actor, route: ResolvedModelRoute, options: DispatchOptions) {
  // Qualification administrators can edit policy and the Registry. The workspace purpose stays authoritative.
  if (route.location !== 'test') {
    const workspace = await c.store.get('workspace', actor.workspace, actor);
    requireValue(
      workspace && workspace.qualification?.kind !== 'iq-oq',
      'IQ/OQ requires the synthetic test route',
      403,
    );
  }
  const { runId, outputCap, authorize } = options;
  const meter = c.budget.meter(actor, route, runId, { purpose: options.purpose });
  const dispatchBaseUrl = gatewayBase(c.egress, route);
  const apiKey =
    !dispatchBaseUrl && route.credentialRef
      ? await readCredential(c.config.credentials, route.credentialRef, route.endpoint)
      : undefined;
  const fetch = dispatchBaseUrl ? undefined : await c.network.direct(route.endpoint, route.location);
  const started = new Map<string, number>();
  const target: Pick<EngineInput, 'apiKey' | 'dispatchBaseUrl' | 'fetch' | 'maxOutputTokens'> = {
    apiKey,
    dispatchBaseUrl,
    fetch,
    maxOutputTokens: outputCap,
  };
  const callbacks: Pick<EngineCallbacks, 'onAttempt' | 'onSettlement'> = {
    onAttempt: async attempt => {
      started.set(attempt.id, Date.now());
      await authorize();
      requireValue(attempt.outputTokensBound >= outputCap, 'Attempt output bound is below the frozen cap', 500);
      await meter.attempt(attempt);
      return c.tickets.issue(attempt, route, { maxTokens: outputCap, reservation: meter.reserves });
    },
    onSettlement: async settlement => {
      c.telemetry?.modelAttempt({
        routeId: String(route.route),
        startedAt: started.get(settlement.id) ?? Date.now(),
        inputTokens: settlement.usage?.input,
        outputTokens: settlement.usage?.output,
        outcome: settlement.outcome,
      });
      started.delete(settlement.id);
      await meter.settle(settlement);
    },
  };
  return { target, callbacks };
}
