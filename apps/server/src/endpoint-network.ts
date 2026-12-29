import { lookup as dnsLookup } from 'node:dns/promises';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { Agent, fetch as undiciFetch } from 'undici';
import { requireValue } from './store.ts';

/**
 * Where a model endpoint may point, decided on the addresses its host resolves to, never on the host text: a name
 * can resolve anywhere, and IPv4 has many spellings (the WHATWG parser normalises decimal, octal and hex forms).
 * Hosted (third-party) endpoints must reach only public addresses; test endpoints only loopback. Company-private
 * routes are not restricted here: the operator attests them.
 */
export type Reach = 'loopback' | 'non-public' | 'public';

const loopback = new BlockList();
loopback.addSubnet('127.0.0.0', 8, 'ipv4');
loopback.addAddress('::1', 'ipv6');

// IANA special-purpose ranges a hosted provider never legitimately sits in. IPv4-mapped IPv6 addresses
// (::ffff:a.b.c.d) are matched against the IPv4 rules by BlockList itself.
const nonPublic = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], // "this network", including 0.0.0.0
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // carrier-grade NAT, also Tailscale
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved and broadcast
] as const)
  nonPublic.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of [
  ['::', 128],
  ['64:ff9b::', 96], // NAT64 can embed any IPv4 address
  ['100::', 64],
  ['2001:db8::', 32],
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['fec0::', 10],
  ['ff00::', 8], // multicast
] as const)
  nonPublic.addSubnet(network, prefix, 'ipv6');

/** Classifies one IP address (IPv4, IPv6 or IPv4-mapped IPv6). */
export function reachOf(address: string): Reach {
  const family = isIP(address) === 6 ? 'ipv6' : 'ipv4';
  if (loopback.check(address, family)) return 'loopback';
  return nonPublic.check(address, family) ? 'non-public' : 'public';
}

/** Every address `hostname` resolves to; an IP literal (bracketed or not) is its own answer. */
export async function resolveHost(hostname: string): Promise<string[]> {
  const host = hostname.replace(/^\[(.*)\]$/, '$1');
  if (isIP(host)) return [host];
  return (await dnsLookup(host, { all: true, verbatim: true })).map(entry => entry.address);
}

/** Why `addresses` are not allowed for a route at `location`, or undefined when they are. */
export function refusal(addresses: string[], location: string) {
  if (!addresses.length) return 'Endpoint host does not resolve';
  const reaches = addresses.map(reachOf);
  if (location === 'hosted' && reaches.some(reach => reach !== 'public'))
    return 'Hosted endpoints cannot be loopback or private-network addresses';
  if (location === 'test' && reaches.some(reach => reach !== 'loopback')) return 'Test endpoints must be loopback';
  return undefined;
}

export type Resolver = (hostname: string) => Promise<string[]>;

/**
 * Where model calls may connect, at registration and at dispatch alike, decided by one resolver. Registration and
 * the pre-dispatch check (`check`) resolve the endpoint's host now and decide on every address. A direct call then
 * goes through `client`, an HTTP client whose sockets resolve again, refuse what the route's location does not
 * allow, and connect only to the addresses they checked, so a DNS answer that changed since the check (rebinding)
 * is refused at connect time. The client is undici's own fetch over undici's own pool: Node's built-in fetch bundles
 * a different undici and refuses this pool. Tests replace `resolve`; the clients follow the replacement.
 */
export class EndpointNetwork {
  private clients = new Map<string, typeof fetch>();

  constructor(public resolve: Resolver = resolveHost) {}

  /** Resolves the endpoint's host now and refuses the endpoint when any address is not allowed at `location`. */
  async check(endpoint: string, location: string) {
    const host = new URL(endpoint).hostname;
    const addresses = await this.resolve(host).catch(() => []);
    const problem = refusal(addresses, location);
    requireValue(!problem, `${problem} (${host} resolves to ${addresses.join(', ') || 'nothing'})`);
  }

  /** The HTTP client for calls to a route at `location` that connects only to addresses it checked. */
  client(location: string): typeof fetch {
    let client = this.clients.get(location);
    if (!client) {
      const pool = new Agent({ connect: { lookup: guardedLookup(location, host => this.resolve(host)) } });
      // undici's Response is the web Response at runtime; only its declared iterator types differ from the DOM's.
      client = ((input: any, init?: any) =>
        undiciFetch(input, { ...init, dispatcher: pool })) as unknown as typeof fetch;
      this.clients.set(location, client);
    }
    return client;
  }

  /**
   * How a direct call (no egress gateway) to this endpoint connects: a hosted endpoint is checked again now and
   * called through `client`; other locations use the ordinary client (undefined).
   */
  async direct(endpoint: string, location: string): Promise<typeof fetch | undefined> {
    if (location !== 'hosted') return undefined;
    await this.check(endpoint, location);
    return this.client(location);
  }
}

/**
 * A `lookup` for sockets to a route at `location`: it resolves, refuses what `location` does not allow, and hands
 * the socket exactly the addresses it checked. IP literals never reach a lookup; registration already checked them.
 */
function guardedLookup(location: string, resolve: Resolver): LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname).then(
      addresses => {
        const problem = refusal(addresses, location);
        if (problem) return callback(Object.assign(new Error(`${problem} (${hostname})`), { code: 'EPINEGRESS' }), '');
        const entries = addresses.map(address => ({ address, family: isIP(address) }));
        if (options.all) return (callback as any)(null, entries);
        callback(null, entries[0].address, entries[0].family);
      },
      error => callback(error, ''),
    );
  };
}
