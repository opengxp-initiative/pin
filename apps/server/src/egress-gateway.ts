import { connect } from 'node:net';
import type { ResolvedModelRoute } from '@pin/core';
import { destinationOf } from '@pin/runtime-pi';
import type { AdmissionTickets } from './admission-tickets.ts';
import { InternalService } from './internal-service.ts';

/**
 * Egress gateway mode (docs/architecture/egress-gateway-decision.md, FR-37). With PIN_EGRESS_GATEWAY_URL set, model
 * requests go to the gateway as `<gateway>/<host><path>` with their admission ticket; the gateway alone holds the
 * provider credentials and forwards only ticketed requests. The app then never reads a provider key.
 */
export class EgressGateway {
  constructor(readonly url: URL) {}

  /** Undefined when the gateway is not configured (in-process dispatch, as before). */
  static fromEnv(env: NodeJS.ProcessEnv, tickets: AdmissionTickets) {
    const raw = env.PIN_EGRESS_GATEWAY_URL;
    if (!raw) return undefined;
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw configError('PIN_EGRESS_GATEWAY_URL is not a URL');
    }
    const plain = ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
    if (!plain || url.search || url.hash || url.pathname !== '/')
      throw configError('PIN_EGRESS_GATEWAY_URL must be http(s)://host[:port] with no path, credentials or query');
    // A per-process key cannot be known to the gateway, so every ticket would be refused.
    if (tickets.source !== 'file') throw configError('PIN_EGRESS_GATEWAY_URL needs PIN_ADMISSION_KEY_FILE');
    return new EgressGateway(url);
  }

  /** Base URL the engine uses instead of the route endpoint; the engines append `/chat/completions`. */
  dispatchBase(route: ResolvedModelRoute) {
    const { host, path } = destinationOf(route.endpoint);
    return `${this.url.origin}/${host}${path.slice(0, -'/chat/completions'.length)}`;
  }

  /** The key ids the gateway trusts, from its health endpoint; null when it does not answer. */
  async trustedKeys(): Promise<string[] | null> {
    try {
      const health = new InternalService('Egress gateway', this.url.origin, { timeoutMs: 3000, maxBytes: 64 * 1024 });
      const reply = await health.call('/healthz');
      const body = reply.json() as { status?: string; ticketKeys?: unknown } | null;
      return reply.ok && body?.status === 'ok' && Array.isArray(body.ticketKeys) ? body.ticketKeys.map(String) : null;
    } catch {
      return null;
    }
  }
}

/** Gateway base URL for a route that leaves the process; the synthetic test route never does. */
export function gatewayBase(egress: EgressGateway | undefined, route: ResolvedModelRoute) {
  return egress && route.location !== 'test' ? egress.dispatchBase(route) : undefined;
}

/**
 * Whether this process can open a TCP connection to a model host itself. With the gateway in place it must not:
 * the app's networks have no route to providers. Only a connection attempt; nothing is sent.
 */
export function directlyReachable(endpoint: string, timeoutMs = 3000) {
  const url = new URL(endpoint);
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  return new Promise<boolean>(resolve => {
    const socket = connect({ host: url.hostname, port, timeout: timeoutMs });
    const done = (reachable: boolean) => {
      socket.destroy();
      resolve(reachable);
    };
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

const configError = (message: string) => Object.assign(new Error(message), { statusCode: 500 });
