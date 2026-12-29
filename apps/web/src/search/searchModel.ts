// Pure search logic: no React, DOM or CSS, so it runs under node tests.

export type SearchKind = 'conversation' | 'run' | 'source' | 'agent' | 'usecase';
export type SearchSectionId = 'chat' | 'documents' | 'apps' | 'agents' | 'admin';

/** One result of GET /api/v1/search. `review` marks a controlled run the caller is assigned to review. */
export interface SearchHit {
  kind: SearchKind;
  id: string;
  title: string;
  snippet: string;
  section: SearchSectionId;
  conversationId?: string;
  runId?: string;
  review?: true;
  score: number;
}

export const SECTION_ORDER: { id: SearchSectionId; label: string }[] = [
  { id: 'chat', label: 'Chats' },
  { id: 'documents', label: 'Documents' },
  { id: 'apps', label: 'Apps' },
  { id: 'agents', label: 'Agents' },
  { id: 'admin', label: 'Admin' },
];

export const MIN_QUERY = 2;

export interface HitGroup {
  id: SearchSectionId;
  label: string;
  items: { hit: SearchHit; index: number }[];
}

/**
 * Groups hits by section in fixed section order, keeping the server's order inside a section.
 * `index` is the position in the flattened list, which is the order the arrow keys walk.
 */
export function groupHits(hits: SearchHit[]): HitGroup[] {
  const groups = SECTION_ORDER.map(section => ({ ...section, items: [] as HitGroup['items'] }));
  const known = new Map(groups.map(group => [group.id, group]));
  const placed = hits.filter(hit => known.has(hit.section));
  // Array.sort is stable, so equal sections keep the server's ranking.
  placed.sort((a, b) => sectionRank(a.section) - sectionRank(b.section));
  placed.forEach((hit, index) => known.get(hit.section)!.items.push({ hit, index }));
  return groups.filter(group => group.items.length);
}

export const flatten = (groups: HitGroup[]): SearchHit[] => groups.flatMap(group => group.items.map(i => i.hit));

const sectionRank = (id: SearchSectionId) => SECTION_ORDER.findIndex(section => section.id === id);

export interface Segment {
  text: string;
  match: boolean;
}

/**
 * Splits text into plain and matched segments. The caller renders segments as React text,
 * never as HTML, so nothing in a title or snippet can inject markup.
 * A query word matches at the start of a word, mirroring the server's prefix search.
 */
export function highlight(text: string, query: string): Segment[] {
  if (!text) return [];
  const words = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))].sort((a, b) => b.length - a.length);
  if (!words.length) return [{ text, match: false }];
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}])(?:${words.map(escapeRegExp).join('|')})`, 'giu');
  const segments: Segment[] = [];
  let last = 0;
  for (const found of text.matchAll(pattern)) {
    const start = found.index!;
    if (start > last) segments.push({ text: text.slice(last, start), match: false });
    segments.push({ text: found[0], match: true });
    last = start + found[0].length;
  }
  if (last < text.length) segments.push({ text: text.slice(last), match: false });
  return segments;
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Next active index for an arrow key. Wraps at both ends; -1 means nothing is active yet. */
export function moveIndex(current: number, delta: 1 | -1, count: number): number {
  if (count <= 0) return -1;
  if (current < 0) return delta === 1 ? 0 : count - 1;
  return (current + delta + count) % count;
}

/** The App.tsx functions the search drives. `navigate` takes a section id. */
export interface SearchNav {
  navigate: (sectionId: string) => void;
  selectConversation: (conversationId: string) => Promise<void> | void;
  openRun: (runId: string) => Promise<void> | void;
}

/**
 * Opens a hit. Own chats, documents and apps open in the section that owns them.
 * Assigned-review runs open in Review, because the reviewer does not own the conversation.
 */
export async function openSearchHit(hit: SearchHit, nav: SearchNav): Promise<void> {
  if (hit.kind === 'agent') return nav.navigate('agents');
  if (hit.kind === 'usecase') return nav.navigate('admin/usecases');
  if (hit.review && hit.runId) {
    await nav.openRun(hit.runId);
    return nav.navigate('review');
  }
  nav.navigate(hit.section);
  if (hit.conversationId) await nav.selectConversation(hit.conversationId);
  if (hit.runId) await nav.openRun(hit.runId);
}
