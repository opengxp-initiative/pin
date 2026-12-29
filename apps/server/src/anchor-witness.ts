import { request as httpRequest } from 'node:http';
import type { KeyObject } from 'node:crypto';
import { keyIdOf, publicKeyFromPem, type SignedAnchor } from './trail-chain.ts';
import type { AnchorRequest, AnchorSigner, SegmentReader } from './anchor-config.ts';

/**
 * Client for the anchor witness (`crates/pin-witness`, docs/architecture/trail-anchoring.md "Anchor witness"). The
 * witness holds the anchor key; Pin sends the chain segment since the witness's last signed head and receives a
 * signed anchor, or a refusal (fork, replay, a head that does not extend). A refusal is never retried with another
 * history: it is an integrity incident.
 *
 * `url` is `http://host:port` (an internal network only the app reaches) or `unix:/path/to/socket`.
 */
export class WitnessSigner implements AnchorSigner {
  readonly mode = 'witness' as const;
  readonly publicKey: KeyObject;
  private queues = new Map<string, Promise<unknown>>();

  constructor(
    private endpoint: WitnessEndpoint,
    readonly publicPem: string,
    readonly keyId: string,
    readonly tsaUrl: string | null,
  ) {
    this.publicKey = publicKeyFromPem(publicPem);
    if (keyIdOf(this.publicKey) !== keyId) throw witnessError(502, 'The witness reports a key id that is not its key');
  }

  get location() {
    return this.endpoint.label;
  }

  /** One request per workspace at a time from this process, so two local callers do not race each other. */
  anchor(request: AnchorRequest, segment: SegmentReader): Promise<SignedAnchor> {
    const previous = this.queues.get(request.workspace) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => this.send(request, segment));
    this.queues.set(request.workspace, next);
    const done = () => void (this.queues.get(request.workspace) === next && this.queues.delete(request.workspace));
    next.then(done, done);
    return next;
  }

  /** The last head the witness signed for a workspace, or null. */
  async lastHead(workspace: string): Promise<{ seq: number; hash: string } | null> {
    const reply = await this.endpoint.call('POST', '/v1/head', { workspace });
    if (reply.status !== 200) throw refusal(reply);
    return reply.body.head ?? null;
  }

  private async send(request: AnchorRequest, segment: SegmentReader) {
    const last = await this.lastHead(request.workspace);
    const links = (await segment(last?.seq ?? 0)).filter(link => link.seq <= request.head.seq);
    const reply = await this.endpoint.call('POST', '/v1/anchors', { ...request, segment: links });
    if (reply.status !== 200) throw refusal(reply);
    const anchor = reply.body as SignedAnchor;
    if (typeof anchor?.statement !== 'string' || typeof anchor.signature !== 'string')
      throw witnessError(502, 'The witness returned no anchor');
    return { statement: anchor.statement, signature: anchor.signature, tsa: anchor.tsa ?? null };
  }
}

/** Reads the witness key at startup; an unreachable or malformed witness stops the app (fail closed). */
export async function connectWitness(url: string) {
  const endpoint = new WitnessEndpoint(url);
  const reply = await endpoint.call('GET', '/v1/key').catch((error: Error) => {
    throw witnessError(500, `The anchor witness at ${endpoint.label} cannot be reached: ${error.message}`);
  });
  if (reply.status !== 200 || typeof reply.body?.publicKey !== 'string')
    throw witnessError(500, `The anchor witness at ${endpoint.label} answered ${reply.status}`);
  return new WitnessSigner(endpoint, reply.body.publicKey, reply.body.keyId, reply.body.tsaUrl ?? null);
}

type Reply = { status: number; body: any };

const TIMEOUT_MS = 60_000;
const MAX_REPLY = 1024 * 1024;

export class WitnessEndpoint {
  readonly label: string;
  private target: { socketPath: string } | { host: string; port: number };

  constructor(url: string) {
    if (url.startsWith('unix:')) {
      this.target = { socketPath: url.slice(5) };
    } else {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' || parsed.username || parsed.password || parsed.search)
        throw witnessError(500, 'PIN_ANCHOR_WITNESS_URL must be http://host:port or unix:/path');
      this.target = { host: parsed.hostname, port: Number(parsed.port || 80) };
    }
    this.label = url;
  }

  call(method: 'GET' | 'POST', path: string, body?: unknown): Promise<Reply> {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          ...this.target,
          method,
          path,
          timeout: TIMEOUT_MS,
          headers: payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {},
        },
        res => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', chunk => {
            size += chunk.length;
            if (size > MAX_REPLY) req.destroy(new Error('witness reply too large'));
            else chunks.push(chunk);
          });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: parse(Buffer.concat(chunks)) }));
          res.on('error', reject);
        },
      );
      req.on('timeout', () => req.destroy(new Error('witness timed out')));
      req.on('error', reject);
      req.end(payload);
    });
  }
}

function parse(bytes: Buffer) {
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    return null;
  }
}

/** Witness refusals keep their code; a chain refusal is a 409 like the app's own continuity check. */
function refusal(reply: Reply) {
  const code = reply.body?.error ?? 'unknown';
  const status = reply.status === 409 || reply.status === 422 ? 409 : 502;
  return Object.assign(
    witnessError(status, `The anchor witness refused to sign (${code}): ${reply.body?.message ?? ''}`),
    {
      witnessCode: code,
    },
  );
}

const witnessError = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
