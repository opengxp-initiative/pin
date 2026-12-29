import { digest } from './store.ts';
import type { Segment } from './extraction-client.ts';

const size = 1500;
export interface Chunk {
  id: string;
  offset: number;
  text: string;
  page?: number;
  section?: string;
}

// Chunk ids hash source digest, offset and text, so the same bytes always produce the same ids and citations.
export function chunkText(hash: string, text: string, segments?: Segment[]): Chunk[] {
  if (!segments?.length) return slices(hash, text, 0, {});
  const chunks: Chunk[] = [];
  let base = 0;
  for (const segment of segments) {
    const anchor = {
      ...(segment.page ? { page: segment.page } : {}),
      ...(segment.section ? { section: segment.section } : {}),
    };
    chunks.push(...slices(hash, segment.text, base, anchor));
    base += segment.text.length + 2; // matches the '\n\n' join in the extractors
  }
  return chunks;
}

function slices(hash: string, text: string, base: number, anchor: Partial<Chunk>): Chunk[] {
  const chunks: Chunk[] = [];
  for (let offset = 0; offset < text.length; offset += size) {
    const part = text.slice(offset, offset + size);
    chunks.push({
      id: digest(hash + ':' + (base + offset) + ':' + part),
      offset: base + offset,
      text: part,
      ...anchor,
    });
  }
  return chunks;
}
