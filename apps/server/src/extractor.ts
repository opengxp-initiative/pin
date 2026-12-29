import type { ExtractionConfig } from './config.ts';
import { requireValue } from './store.ts';
import { PandocClient } from './pandoc-client.ts';
import { ExtractionClient, type Extracted, type Segment } from './extraction-client.ts';
import { ExtractWorker } from './extract-worker.ts';

// Routing only. This process never parses PDF or DOCX itself: the bytes go to the extraction worker (apps/extract)
// or to the OCR and pandoc sidecars, all of which run without secrets (invariant 10). Text formats are decoded here.

/**
 * OCR routing heuristic: a PDF needs OCR when its text layer is empty, averages under 40 non-space characters per
 * page, or at least 30% of its pages fall below the per-page minimum (mixed scan and born-digital files).
 */
export function needsOcr(pages: Segment[], minPageChars = 20): boolean {
  if (pages.length === 0) return true;
  const sizes = pages.map(p => p.text.replace(/\s/g, '').length);
  const mean = sizes.reduce((a, b) => a + b, 0) / sizes.length;
  return mean < 40 || sizes.filter(n => n < minPageChars).length / sizes.length >= 0.3;
}

/** Text and provenance of an uploaded document; `settings` names the optional OCR and pandoc sidecars. */
export async function extract(name: string, raw: Buffer, settings: ExtractionConfig): Promise<Extracted> {
  requireValue(raw.length <= 10 * 1024 * 1024, 'Document exceeds 10 MB limit', 413);
  if (/\.docx$/i.test(name)) return extractDocx(raw, settings);
  if (/\.pdf$/i.test(name)) return extractPdf(raw, settings);
  requireValue(/\.(txt|md)$/i.test(name), 'Supported formats: TXT, Markdown, PDF (scans need OCR) and DOCX');
  return {
    text: raw.toString('utf8'),
    extraction: 'utf8@1',
    info: {
      engine: 'utf8',
      version: '1',
      ocrUsed: false,
      language: null,
      confidence: null,
      lowConfidence: false,
      pages: null,
    },
  };
}

// With a pandoc server configured, tracked changes stay visible. If it is down the worker's mammoth answers, whose
// provenance (engine "mammoth") tells the reader that tracked changes were flattened.
async function extractDocx(raw: Buffer, settings: ExtractionConfig): Promise<Extracted> {
  const pandoc = PandocClient.configured(settings);
  if (pandoc) {
    try {
      return await pandoc.docx(raw);
    } catch {
      /* fall through to the worker */
    }
  }
  return ExtractWorker.configured(settings).extract('docx', raw);
}

async function extractPdf(raw: Buffer, settings: ExtractionConfig): Promise<Extracted> {
  const layer = await ExtractWorker.configured(settings).extract('pdf', raw);
  const pages = layer.segments ?? [];
  const client = ExtractionClient.configured(settings);
  // A page counts as scanned below `ocrMinPageChars` non-space characters (PIN_OCR_MIN_PAGE_CHARS).
  const ocr = needsOcr(pages, settings.ocrMinPageChars);
  if (client && (ocr || settings.structure)) {
    try {
      return await client.convert(raw, { ocr });
    } catch (error) {
      // OCR is the only way to read a scan, so its failure is loud; layout-only failure falls back to the text layer.
      if (ocr) throw error;
    }
  }
  return layer;
}
