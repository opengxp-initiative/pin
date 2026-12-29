import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Config } from './config.ts';
import { isolationFacts } from './isolation.ts';
import { ParseJobs } from './jobs.ts';
import { Refusal, mediaTypes, type Format, type RefusalCode } from './types.ts';

export const workerVersion = '0.1.0';

const statusOf: Record<RefusalCode, number> = {
  unauthorized: 401,
  not_found: 404,
  unsupported_type: 415,
  too_large: 413,
  too_many_pages: 413,
  text_too_large: 413,
  unreadable: 422,
  timeout: 422,
  resource_limit: 422,
  busy: 503,
};

// A PDF header may follow a little leading junk (pdf.js accepts it); a DOCX is a zip and starts with its magic.
const looksLike: Record<Format, (raw: Buffer) => boolean> = {
  pdf: raw => raw.subarray(0, 1024).includes('%PDF-'),
  docx: raw => raw.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])),
};

/**
 * Internal HTTP API of the extraction worker:
 *   GET  /health                          liveness, no authentication, no detail
 *   GET  /v1/facts                        version, limits and isolation self-report (bearer token)
 *   POST /v1/extract/pdf | /v1/extract/docx  raw document bytes with the exact media type (bearer token)
 * Answers are JSON. Refusals carry only a code from a fixed list.
 */
export class ExtractServer {
  readonly http: Server;
  private jobs: ParseJobs;
  private expected: Buffer;

  constructor(private config: Config) {
    this.jobs = new ParseJobs(config.limits, config.concurrency, config.queue);
    this.expected = Buffer.from(config.tokenSha256, 'hex');
    this.http = createServer((req, res) => void this.handle(req, res));
    this.http.headersTimeout = 10_000;
    this.http.requestTimeout = config.limits.parseTimeoutMs + 30_000;
    this.http.maxHeadersCount = 50;
  }

  listen(port = this.config.port, host = this.config.host) {
    return new Promise<number>(resolve =>
      this.http.listen(port, host, () => resolve((this.http.address() as { port: number }).port)),
    );
  }

  close() {
    return new Promise<void>(resolve => this.http.close(() => resolve()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    try {
      const route = `${req.method} ${req.url}`;
      if (route === 'GET /health') return send(res, 200, { status: 'ok' });
      if (!this.authorized(req)) throw new Refusal('unauthorized');
      if (route === 'GET /v1/facts') return send(res, 200, await this.facts());
      const format = /^POST \/v1\/extract\/(pdf|docx)$/.exec(route)?.[1] as Format | undefined;
      if (!format) throw new Refusal('not_found');
      const raw = await this.body(req, format);
      const answer = JSON.stringify(await this.jobs.run(format, raw));
      if (Buffer.byteLength(answer) > this.config.limits.maxResponseBytes) throw new Refusal('text_too_large');
      send(res, 200, answer);
    } catch (error) {
      const code: RefusalCode = error instanceof Refusal ? error.code : 'unreadable';
      if (!res.headersSent) send(res, statusOf[code], { error: code }, true);
    }
  }

  private authorized(req: IncomingMessage) {
    const header = req.headers.authorization ?? '';
    if (!header.startsWith('Bearer ')) return false;
    const presented = createHash('sha256').update(header.slice(7)).digest();
    return timingSafeEqual(presented, this.expected);
  }

  /** Reads the body only when the media type and declared length are acceptable, then checks the magic bytes. */
  private async body(req: IncomingMessage, format: Format) {
    const type = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (type !== mediaTypes[format]) throw new Refusal('unsupported_type');
    const limit = this.config.limits.maxBytes;
    if (Number(req.headers['content-length'] ?? 0) > limit) throw new Refusal('too_large');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit) throw new Refusal('too_large');
      chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks);
    if (!looksLike[format](raw)) throw new Refusal('unsupported_type');
    return raw;
  }

  private async facts() {
    return {
      service: 'pin-extract',
      version: workerVersion,
      node: process.version,
      engines: { 'pdf-parse': '2.4.5', mammoth: '1.13.0' },
      limits: { ...this.config.limits, concurrency: this.config.concurrency, queue: this.config.queue },
      isolation: await isolationFacts(this.config.egressProbe),
    };
  }
}

function send(res: ServerResponse, status: number, body: unknown, close = false) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...(close ? { connection: 'close' } : {}),
  });
  res.end(text);
}
