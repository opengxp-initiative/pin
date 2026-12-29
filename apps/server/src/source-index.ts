import MiniSearch from 'minisearch';

const stopwords = new Set(
  `a an and are as at be but by for from has have how i in is it its of on or that the their then there these this to was were what when where which who will with you your`.split(
    ' ',
  ),
);

export interface SourceHit {
  sourceId: string;
  name: string;
  chunkId: string;
  offset: number;
  digest: string;
  text: string;
  score: number;
  terms: string[];
  citation: string;
  page?: number;
  section?: string;
  /** Set when the text came from OCR: show it and keep it in the citation. */
  caution?: string;
}

// Normalizes one term; stopwords map to null so MiniSearch drops them at index and query time.
const processTerm = (term: string) => {
  const lower = term.toLowerCase();
  return stopwords.has(lower) ? null : lower;
};

// Ranked BM25 retrieval over the retained chunks of one run. Built per call: the corpora are small.
export class SourceIndex {
  private index = new MiniSearch({ fields: ['text'], idField: 'key', processTerm });
  private chunks = new Map<string, Omit<SourceHit, 'score' | 'terms'>>();

  constructor(sources: any[]) {
    for (const source of sources) for (const chunk of source.chunks) this.add(source, chunk);
  }

  search(query: string, limit: number): SourceHit[] {
    const hits = this.index.search(query, { fuzzy: 0.2, prefix: true, combineWith: 'OR' }).map(result => ({
      ...this.chunks.get(result.id)!,
      score: Math.round(result.score * 1e6) / 1e6,
      terms: [...result.terms].sort(),
    }));
    return hits.sort(compareHits).slice(0, limit);
  }

  private add(source: any, chunk: any) {
    const key = `${source.id}:${chunk.id}`;
    this.chunks.set(key, {
      sourceId: source.id,
      name: source.name,
      chunkId: chunk.id,
      offset: chunk.offset,
      digest: source.digest,
      text: chunk.text,
      citation: citationOf(source, chunk),
      ...(chunk.page ? { page: chunk.page } : {}),
      ...(chunk.section ? { section: chunk.section } : {}),
      ...(source.extractionInfo?.ocrUsed ? { caution: ocrCaution(source.extractionInfo) } : {}),
    });
    this.index.add({ key, text: chunk.text });
  }
}

// Score first, then source id, then chunk offset, so equal scores never depend on storage order.
function compareHits(a: SourceHit, b: SourceHit) {
  return b.score - a.score || a.sourceId.localeCompare(b.sourceId) || a.offset - b.offset;
}

// Page and section ride in the fragment after the digest, so older parsers that read chunk and sha256 still work.
function citationOf(source: any, chunk: any) {
  const base = `pin-source:${source.id}#chunk=${chunk.id}&sha256=${source.digest}`;
  const page = chunk.page ? `&page=${chunk.page}` : '';
  const section = chunk.section ? `&section=${encodeURIComponent(chunk.section.slice(0, 80))}` : '';
  return base + page + section + (source.extractionInfo?.ocrUsed ? '&ocr=1' : '');
}

export function ocrCaution(info: { lowConfidence?: boolean }) {
  return info.lowConfidence ? 'OCR text with low confidence, verify against source' : 'OCR text, verify against source';
}
