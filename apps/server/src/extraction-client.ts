import type { ExtractionConfig } from './config.ts';
import { requireValue } from './store.ts';
import { InternalService } from './internal-service.ts';

export interface Segment {
  page: number | null;
  section: string | null;
  text: string;
}
export interface ExtractionInfo {
  engine: string;
  version: string;
  ocrUsed: boolean;
  language: string | null;
  confidence: number | null;
  lowConfidence: boolean;
  pages: number | null;
  /** DOCX only: count of tracked insertions and deletions kept visible in the text. */
  trackedChanges?: number;
}
export interface Extracted {
  text: string;
  extraction: string;
  segments?: Segment[];
  info: ExtractionInfo;
}
export interface ConvertOptions {
  ocr: boolean;
}

// Client for the optional Docling Serve sidecar (docs/architecture/document-extraction.md). The sidecar parses
// untrusted documents, so its answer is data: size-capped, schema-checked and never trusted for authority.
export class ExtractionClient {
  private versionCache?: string;

  constructor(
    private baseUrl: string,
    private settings: ExtractionConfig,
  ) {}

  /** The sidecar the server is configured with (PIN_EXTRACTION_URL), if any. */
  static configured(settings: ExtractionConfig): ExtractionClient | undefined {
    return settings.url ? new ExtractionClient(settings.url.replace(/\/+$/, ''), settings) : undefined;
  }

  async convert(raw: Buffer, options: ConvertOptions): Promise<Extracted> {
    const form = new FormData();
    form.append('files', new Blob([new Uint8Array(raw)], { type: 'application/pdf' }), 'document.pdf');
    form.append('to_formats', 'json');
    form.append('do_ocr', String(options.ocr));
    form.append('force_ocr', String(options.ocr && this.settings.ocrForce));
    form.append('ocr_engine', this.settings.ocrEngine);
    form.append('include_images', 'false');
    form.append('image_export_mode', 'placeholder');
    form.append('page_range', '1');
    form.append('page_range', this.settings.maxPages);
    for (const language of this.settings.ocrLanguages) form.append('ocr_lang', language);
    const body = await this.call('/v1/convert/file', { method: 'POST', body: form });
    return parseDoclingResponse(body, {
      version: await this.version(),
      ocr: options.ocr,
      language: options.ocr ? this.settings.ocrLanguages.join(',') : null,
      minConfidence: this.settings.ocrMinConfidence,
    });
  }

  private async version() {
    if (this.versionCache) return this.versionCache;
    try {
      const v = JSON.parse(await this.call('/version', {}));
      const parts = [`docling-serve@${v['docling-serve']}`, `docling@${v.docling}`].filter(
        p => !p.includes('undefined'),
      );
      // Provenance text from the sidecar: bounded like the rest of its answer.
      return (this.versionCache = parts.join('+').slice(0, 100) || 'unknown');
    } catch {
      return 'unknown';
    }
  }

  private async call(path: string, init: { method?: string; body?: BodyInit }): Promise<string> {
    const { timeoutMs, maxResponseBytes: maxBytes } = this.settings;
    const answer = await new InternalService('Extraction service', this.baseUrl, { timeoutMs, maxBytes }).call(
      path,
      init,
    );
    requireValue(answer.ok, `Extraction service refused the document (${answer.status})`, 502);
    return answer.text;
  }
}

interface ParseContext {
  version: string;
  ocr: boolean;
  language: string | null;
  minConfidence: number;
}

export function parseDoclingResponse(body: string, ctx: ParseContext): Extracted {
  let parsed: any;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw Object.assign(new Error('Extraction service returned invalid JSON'), { statusCode: 502 });
  }
  const doc = parsed?.document?.json_content;
  requireValue(parsed?.status !== 'failure' && doc && typeof doc === 'object', 'Extraction failed', 502);
  const segments = segmentsOf(doc);
  const confidence = scoreOf(parsed);
  const pages = doc.pages && typeof doc.pages === 'object' ? Object.keys(doc.pages).length : null;
  return {
    text: segments.map(s => s.text).join('\n\n'),
    extraction: `docling-serve/${ctx.ocr ? 'ocr' : 'layout'}`,
    segments,
    info: {
      engine: 'docling-serve',
      version: ctx.version,
      ocrUsed: ctx.ocr,
      language: ctx.language,
      confidence,
      lowConfidence: ctx.ocr && confidence !== null && confidence < ctx.minConfidence,
      pages,
    },
  };
}

// Mean OCR score in 0..1 when the sidecar reports one; null when it does not (never guessed).
function scoreOf(parsed: any): number | null {
  const raw = parsed?.document?.confidence?.ocr_score ?? parsed?.confidence?.ocr_score;
  return typeof raw === 'number' && raw >= 0 && raw <= 1 ? Math.round(raw * 1000) / 1000 : null;
}

// Walks the DoclingDocument body in reading order; merges neighbouring blocks of one page and section. The body is
// a tree, so each node is read once: an answer that references one node from many parents cannot multiply the work.
export function segmentsOf(doc: any): Segment[] {
  const segments: Segment[] = [];
  const seen = new Set<string>();
  let section: string | null = null;
  const add = (page: number | null, text: string) => {
    const last = segments.at(-1);
    if (last && last.page === page && last.section === section) last.text += '\n' + text;
    else segments.push({ page, section, text });
  };
  const visit = (ref: string | undefined, depth: number) => {
    const node = resolve(doc, ref);
    if (!node || depth > 20 || seen.has(ref!)) return;
    seen.add(ref!);
    const pageNo = node.prov?.[0]?.page_no;
    const page = Number.isInteger(pageNo) && pageNo > 0 ? (pageNo as number) : null;
    if (typeof node.text === 'string' && node.text.trim()) {
      // Docling moves list numbering ("4.") into `marker`; keep it, since SOP clause numbers are citations.
      const body = (node.marker ? `${node.marker} ${node.text}` : node.text).trim();
      if (node.label === 'section_header' || node.label === 'title') section = body.slice(0, 200);
      add(page, body);
    } else if (node.data?.grid) add(page, tableText(node.data.grid));
    for (const child of node.children ?? []) visit(child.$ref, depth + 1);
  };
  for (const child of doc.body?.children ?? []) visit(child.$ref, 0);
  return segments;
}

function resolve(doc: any, ref?: string) {
  const match = /^#\/(texts|tables|groups|pictures)\/(\d+)$/.exec(ref ?? '');
  return match ? doc[match[1]]?.[Number(match[2])] : undefined;
}

function tableText(grid: any[][]) {
  return grid.map(row => row.map(cell => String(cell?.text ?? '').trim()).join(' | ')).join('\n');
}
