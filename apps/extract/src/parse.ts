import { PDFParse } from 'pdf-parse';
import mammoth from 'mammoth';
import type { Limits } from './config.ts';
import { Refusal, type Extracted, type ExtractionInfo, type Format, type Segment } from './types.ts';
import { checkZipDirectory } from './zip-guard.ts';

// The parsers that used to run inside the server (apps/server/src/extractor.ts before the worker existed). Output
// strings and provenance are unchanged, so retained extractions, chunk ids and citations stay comparable.

const plain = (engine: string, version: string): ExtractionInfo => ({
  engine,
  version,
  ocrUsed: false,
  language: null,
  confidence: null,
  lowConfidence: false,
  pages: null,
});

/** Runs inside a fresh parse thread (parse-thread.ts); one document per thread, nothing shared between documents. */
export async function parse(format: Format, raw: Uint8Array, limits: Limits): Promise<Extracted> {
  const result = format === 'pdf' ? await textLayer(raw, limits) : await docx(raw, limits);
  if (result.text.length > limits.maxTextChars) throw new Refusal('text_too_large');
  return result;
}

async function docx(raw: Uint8Array, limits: Limits): Promise<Extracted> {
  checkZipDirectory(raw, limits);
  const value = await mammoth.extractRawText({ buffer: Buffer.from(raw) }).then(
    r => r.value,
    () => {
      throw new Refusal('unreadable');
    },
  );
  return { text: value, extraction: 'mammoth@1.13.0', info: plain('mammoth', '1.13.0') };
}

async function textLayer(raw: Uint8Array, limits: Limits): Promise<Extracted> {
  const pages = await pdfPages(raw, limits);
  return {
    text: pages.map(p => p.text).join('\n\n'),
    extraction: 'pdf-parse@2.4.5/text',
    segments: pages,
    info: { ...plain('pdf-parse', '2.4.5'), pages: pages.length },
  };
}

async function pdfPages(raw: Uint8Array, limits: Limits): Promise<Segment[]> {
  // No eval of font programs and no system fonts: text extraction needs neither.
  const parser = new PDFParse({
    data: raw,
    isEvalSupported: false,
    useSystemFonts: false,
    disableFontFace: true,
    verbosity: 0,
  });
  try {
    const result = await parser.getText({ first: limits.maxPages }).catch(() => {
      throw new Refusal('unreadable');
    });
    if (result.total > limits.maxPages) throw new Refusal('too_many_pages');
    return result.pages.map(p => ({ page: p.num, section: null, text: p.text.trim() }));
  } finally {
    await parser.destroy().catch(() => undefined);
  }
}
