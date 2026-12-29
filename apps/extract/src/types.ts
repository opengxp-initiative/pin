// Wire contract of the extraction worker. The server does not import these types: it validates every answer
// against its own schema (apps/server/src/extract-worker.ts), because the worker's output is untrusted.

export type Format = 'pdf' | 'docx';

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
}

export interface Extracted {
  text: string;
  extraction: string;
  segments?: Segment[];
  info: ExtractionInfo;
}

/** Every refusal the worker can give. The server maps codes to its own messages; it never shows worker text. */
export type RefusalCode =
  | 'unauthorized'
  | 'not_found'
  | 'unsupported_type'
  | 'too_large'
  | 'too_many_pages'
  | 'text_too_large'
  | 'unreadable'
  | 'timeout'
  | 'resource_limit'
  | 'busy';

// Files loaded by the parse thread run under Node's type stripping (no parameter properties, no enums).
export class Refusal extends Error {
  readonly code: RefusalCode;
  constructor(code: RefusalCode) {
    super(code);
    this.code = code;
  }
}

export const mediaTypes: Record<Format, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};
