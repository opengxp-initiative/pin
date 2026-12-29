import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { Extracted } from './extraction-client.ts';
import { InternalService, type ServiceAnswer } from './internal-service.ts';
import type { ExtractionConfig } from './config.ts';
import { requireValue } from './store.ts';

export type BinaryFormat = 'pdf' | 'docx';

const mediaTypes: Record<BinaryFormat, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

// The worker's refusal codes mapped to the server's own words; worker-supplied text is never shown.
const refusals: Record<string, [number, string]> = {
  unsupported_type: [415, 'The file content does not match its PDF or DOCX extension'],
  too_large: [413, 'Document exceeds the extraction size limits'],
  too_many_pages: [413, 'PDF exceeds the page limit of the extraction service'],
  text_too_large: [400, 'No extractable text (a scanned PDF needs the OCR extraction service) or extraction too large'],
  unreadable: [422, 'The document could not be read: it is damaged or not a valid PDF or DOCX'],
  timeout: [504, 'Document extraction timed out'],
  resource_limit: [422, 'The document needs more memory than the extraction service allows'],
  busy: [503, 'Document extraction is busy; try again shortly'],
};

const text = z.string().max(200_000);
const segment = z.strictObject({ page: z.number().int().positive().nullable(), section: z.null(), text });
// Only what the worker's two parsers can produce: anything else means a broken or compromised worker.
const answer = z.discriminatedUnion('extraction', [
  z.strictObject({
    text,
    extraction: z.literal('pdf-parse@2.4.5/text'),
    segments: z.array(segment).max(10_000),
    info: z.strictObject({
      engine: z.literal('pdf-parse'),
      version: z.literal('2.4.5'),
      ocrUsed: z.literal(false),
      language: z.null(),
      confidence: z.null(),
      lowConfidence: z.literal(false),
      pages: z.number().int().nonnegative(),
    }),
  }),
  z.strictObject({
    text,
    extraction: z.literal('mammoth@1.13.0'),
    info: z.strictObject({
      engine: z.literal('mammoth'),
      version: z.literal('1.13.0'),
      ocrUsed: z.literal(false),
      language: z.null(),
      confidence: z.null(),
      lowConfidence: z.literal(false),
      pages: z.null(),
    }),
  }),
]);

const fail = (message: string, statusCode: number) => Object.assign(new Error(message), { statusCode });

/**
 * Client for the extraction worker (apps/extract): PDF and DOCX bytes are parsed there, outside this process, which
 * holds the KEK, the anchor key and provider credentials (invariant 10). There is no in-process fallback: without a
 * configured worker, binary documents are refused. The answer is untrusted data: size-capped and schema-checked.
 */
export class ExtractWorker {
  private service: InternalService;

  constructor(baseUrl: string, token: string, timeoutMs = 90_000, maxBytes = 4 * 1024 * 1024) {
    this.service = new InternalService(
      'Extraction worker',
      baseUrl,
      { timeoutMs, maxBytes },
      { authorization: `Bearer ${token}`, accept: 'application/json' },
    );
  }

  /** The configured worker; throws 503 when PDF or DOCX would need one and none is configured. */
  static configured(settings: ExtractionConfig): ExtractWorker {
    const { url, tokenFile: file, timeoutMs, maxResponseBytes } = settings.worker;
    requireValue(url, 'PDF and DOCX extraction needs the extraction worker (PIN_EXTRACT_URL is not set)', 503);
    requireValue(file, 'Extraction worker token is not configured (PIN_EXTRACT_TOKEN_FILE)', 503);
    let token = '';
    try {
      token = readFileSync(file, 'utf8').trim();
    } catch {
      /* reported below */
    }
    requireValue(token.length >= 32, 'Extraction worker token is missing or too short', 503);
    return new ExtractWorker(url.replace(/\/+$/, ''), token, timeoutMs, maxResponseBytes);
  }

  async extract(format: BinaryFormat, raw: Buffer): Promise<Extracted> {
    const reply = await this.service.call(`/v1/extract/${format}`, {
      method: 'POST',
      headers: { 'content-type': mediaTypes[format] },
      body: new Uint8Array(raw),
    });
    if (!reply.ok) throw refusal(reply);
    const parsed = answer.safeParse(json(reply));
    if (!parsed.success) throw fail('Extraction worker returned an invalid answer', 502);
    return parsed.data;
  }

  /** Version, limits and the worker's isolation self-report, for the IQ. */
  async facts(): Promise<Record<string, any>> {
    const reply = await this.service.call('/v1/facts');
    requireValue(reply.ok, `Extraction worker refused the facts request (${reply.status})`, 502);
    return json(reply) as Record<string, any>;
  }
}

function json(reply: ServiceAnswer) {
  requireValue(reply.type.startsWith('application/json'), 'Extraction worker answered with an unexpected type', 502);
  return reply.json();
}

function refusal(reply: ServiceAnswer) {
  let code = '';
  try {
    code = String(JSON.parse(reply.text.slice(0, 200)).error ?? '');
  } catch {
    /* unknown answer */
  }
  const known = Object.hasOwn(refusals, code) ? refusals[code] : undefined;
  return known ? fail(known[1], known[0]) : fail(`Extraction worker failed (${reply.status})`, 502);
}

/** For the IQ: whether a worker is configured and what it reports about itself (passed through as data). */
export async function extractWorkerFacts(settings: ExtractionConfig) {
  const { url } = settings.worker;
  if (!url) return { configured: false, host: null, reachable: false, problem: null, worker: null };
  const host = URL.canParse(url) ? new URL(url).host : null;
  try {
    const facts = await ExtractWorker.configured(settings).facts();
    const { service, version, node, engines, limits, isolation } = facts ?? {};
    const worker = { service, version, node, engines, limits, isolation };
    return { configured: true, host, reachable: true, problem: null, worker };
  } catch (error: any) {
    return { configured: true, host, reachable: false, problem: String(error?.message ?? error), worker: null };
  }
}
