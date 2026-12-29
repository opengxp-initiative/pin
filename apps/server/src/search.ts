import { z } from 'zod';
import MiniSearch from 'minisearch';
import type { Context } from './context.ts';
import type { Actor, RecordData } from './store.ts';
import { canOpenRun } from './access.ts';
import { Agents } from './agents.ts';
import { Usecases } from './usecases.ts';

export type SearchKind = 'conversation' | 'run' | 'source' | 'agent' | 'usecase';
export type SearchSection = 'chat' | 'documents' | 'apps' | 'agents' | 'admin';

export interface SearchHit {
  kind: SearchKind;
  id: string;
  title: string;
  snippet: string;
  section: SearchSection;
  conversationId?: string;
  runId?: string;
  review?: true;
  score: number;
}

interface Doc {
  key: string;
  // Docs with the same group collapse to the best one (a source's many chunks).
  group: string;
  title: string;
  body: string;
  // Where a run's output starts inside `body`; a match from there on is an answer match.
  outputAt?: number;
  hit: Omit<SearchHit, 'snippet' | 'score'>;
}

const MAX_RUNS = 500;
const MAX_CONVERSATIONS = 500;
const MAX_CHUNKS = 2000;
const MAX_BODY = 20_000;
const SNIPPET = 160;
const query = z.object({
  q: z.string().trim().min(2).max(200),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

/**
 * Global search. It indexes only records the caller may already open through existing routes,
 * so it can never reveal another person's chat, even to an admin (invariant 9).
 */
export function searchRoutes(c: Context) {
  c.app.get('/api/v1/search', async req => {
    const actor = await c.auth.actor(req, 'runs:read');
    const { q, limit } = query.parse(req.query);
    const hits = rank(await collect(c, actor), q, limit);
    await recordSearch(c, actor, hits);
    return hits;
  });
}

// The query text is never stored: it may itself be sensitive. Only counts, kinds and reviewed run ids are.
async function recordSearch(c: Context, actor: Actor, hits: SearchHit[]) {
  const kinds: Record<string, number> = {};
  for (const hit of hits) kinds[hit.kind] = (kinds[hit.kind] ?? 0) + 1;
  const reviewRunIds = hits.filter(hit => hit.review).map(hit => hit.runId);
  await c.store.event(actor, 'search.performed', { hits: hits.length, kinds, reviewRunIds });
}

async function collect(c: Context, actor: Actor): Promise<Doc[]> {
  const runs = await searchRuns(c, actor);
  return [
    ...(await conversationDocs(c, actor)),
    ...runs.map(run => runDoc(actor, run)),
    ...(await sourceDocs(c, actor, runs)),
    ...(await agentDocs(c, actor)),
    ...(await usecaseDocs(c, actor)),
  ];
}

// Restrict candidates before the limit, then apply the same authority check as opening an individual run.
async function searchRuns(c: Context, actor: Actor) {
  const { rows } = await c.store.pool.query<{ data: RecordData }>(
    `SELECT data FROM records WHERE kind='run' AND workspace=$1 AND tenant=$2
     AND data->>'workspace'=$1 AND data->>'private' IS DISTINCT FROM 'true'
     AND (data->>'actorId'=$3 OR ($4::boolean AND data->>'mode'<>'chat'
       AND (data->'reviewers') @> jsonb_build_array($3::text)))
     ORDER BY data->>'createdAt' DESC NULLS LAST, id LIMIT $5`,
    [actor.workspace, actor.tenant, actor.id, ['reviewer', 'admin'].includes(actor.role), MAX_RUNS],
  );
  const kept = rows
    .map(row => row.data)
    .filter(run => !run.private && run.workspace === actor.workspace && canOpenRun(actor, run));
  return (await c.store.openMany('run', kept, actor.workspace)).filter(run => !run.erased);
}

// Own conversations only, by title. Reviewers get runs through `canOpenRun`, never whole chats.
async function conversationDocs(c: Context, actor: Actor): Promise<Doc[]> {
  // The latest turn of a retained title can predate the run page. Look up only its mode via the thread index.
  const { rows } = await c.store.pool.query<{ data: RecordData; mode: string | null }>(
    `SELECT c.data, (
       SELECT r.data->>'mode' FROM records r WHERE r.kind='run' AND r.workspace=$1 AND r.tenant=$2
       AND r.data->>'conversationId'=c.id ORDER BY r.data->>'createdAt' DESC NULLS LAST, r.id LIMIT 1
     ) AS mode FROM records c WHERE c.kind='conversation' AND c.workspace=$1 AND c.tenant=$2
     AND c.data->>'actorId'=$3 AND c.data->>'private' IS DISTINCT FROM 'true'
     ORDER BY c.data->>'createdAt' DESC NULLS LAST, c.id LIMIT $4`,
    [actor.workspace, actor.tenant, actor.id, MAX_CONVERSATIONS],
  );
  const modes = new Map(rows.map(({ data, mode }) => [data.id, mode]));
  const kept = rows.map(row => row.data).filter(item => item.actorId === actor.id && !item.private);
  const own = (await c.store.openMany('conversation', kept, actor.workspace)).filter(item => !item.erased);
  return own.map(item => ({
    key: `conversation:${item.id}`,
    group: `conversation:${item.id}`,
    title: String(item.title ?? ''),
    body: '',
    hit: {
      kind: 'conversation',
      id: item.id,
      title: item.title || 'Untitled',
      section: sectionOf(modes.get(item.id) ?? item.mode),
      conversationId: item.id,
    },
  }));
}

function runDoc(actor: Actor, run: RecordData): Doc {
  const input = String(run.input ?? '');
  return {
    outputAt: input.length + 1,
    key: `run:${run.id}`,
    group: `run:${run.id}`,
    title: firstLine(input),
    body: `${input}\n${run.output ?? ''}`.slice(0, MAX_BODY),
    hit: {
      kind: 'run',
      id: run.id,
      title: firstLine(input) || 'Untitled run',
      section: sectionOf(run.mode),
      conversationId: run.conversationId,
      runId: run.id,
      ...reviewFlag(actor, run),
    },
  };
}

// Retained sources of runs the caller can open. `runs` is already filtered by `canOpenRun`.
async function sourceDocs(c: Context, actor: Actor, runs: RecordData[]): Promise<Doc[]> {
  if (!runs.length) return [];
  const byId = new Map(runs.map(run => [run.id, run]));
  const docs: Doc[] = [];
  // Each retained source contributes at least one chunk, including legacy sources with only text.
  const { rows } = await c.store.pool.query<{ data: RecordData }>(
    `SELECT data FROM records WHERE kind='source' AND workspace=$1 AND tenant=$2
     AND data->>'runId'=ANY($3::text[]) AND data->'chunks' IS DISTINCT FROM '[]'::jsonb
     ORDER BY id LIMIT $4`,
    [actor.workspace, actor.tenant, [...byId.keys()], MAX_CHUNKS],
  );
  for (const { data: source } of rows) {
    const run = byId.get(source.runId);
    if (!run) continue;
    const chunks: { id: string; text: string }[] = source.chunks ?? [{ id: '0', text: source.text ?? '' }];
    for (const chunk of chunks) {
      if (docs.length >= MAX_CHUNKS) return docs;
      docs.push({
        key: `source:${source.id}:${chunk.id}`,
        group: `source:${source.id}`,
        title: String(source.name ?? ''),
        body: String(chunk.text ?? '').slice(0, MAX_BODY),
        hit: {
          kind: 'source',
          id: source.id,
          title: source.name,
          section: sectionOf(run.mode),
          conversationId: run.conversationId,
          runId: run.id,
          ...reviewFlag(actor, run),
        },
      });
    }
  }
  return docs;
}

// Instructions are never indexed; admins also list unapproved versions, so keep only the approved head.
async function agentDocs(c: Context, actor: Actor): Promise<Doc[]> {
  const views = await new Agents(c).listViews(actor);
  return views
    .filter(view => view.status === 'approved' && view.current)
    .map(view => ({
      key: `agent:${view.id}`,
      group: `agent:${view.id}`,
      title: view.name,
      body: String(view.description ?? ''),
      hit: { kind: 'agent', id: view.id, title: view.name, section: 'agents' },
    }));
}

// Same visibility as GET /usecases; one entry per use case, preferring its approved version.
async function usecaseDocs(c: Context, actor: Actor): Promise<Doc[]> {
  const best = new Map<string, RecordData>();
  for (const view of await new Usecases(c).listViews(actor)) {
    const kept = best.get(view.id);
    if (!kept || rankUsecase(view) > rankUsecase(kept)) best.set(view.id, view);
  }
  return [...best.values()].map(view => ({
    key: `usecase:${view.id}`,
    group: `usecase:${view.id}`,
    title: view.name,
    body: String(view.rationale ?? ''),
    hit: { kind: 'usecase', id: view.id, title: view.name, section: 'admin' },
  }));
}

function rank(docs: Doc[], q: string, limit: number): SearchHit[] {
  const index = new MiniSearch<Doc>({
    fields: ['title', 'body'],
    idField: 'key',
    searchOptions: { prefix: true, fuzzy: 0.2, boost: { title: 3 }, combineWith: 'AND' },
  });
  index.addAll(docs);
  const byKey = new Map(docs.map(doc => [doc.key, doc]));
  const seen = new Set<string>();
  const hits: RankedHit[] = [];
  const results = index.search(q).sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  for (const result of results) {
    const doc = byKey.get(result.id)!;
    if (seen.has(doc.group)) continue;
    seen.add(doc.group);
    const score = Math.round(result.score * 1e6) / 1e6;
    const fromOutput = doc.outputAt !== undefined && firstMatch(doc.body, result.terms) >= doc.outputAt;
    hits.push({ ...doc.hit, snippet: snippet(doc, result.terms), score, fromOutput });
  }
  return mergeConversations(hits)
    .slice(0, limit)
    .map(({ fromOutput: _, ...hit }) => hit);
}

export type RankedHit = SearchHit & { fromOutput: boolean };

// A run and the conversation it created often both match. Show the conversation once, under its own title:
// as the run hit when the match is in the answer (it carries that snippet), otherwise as the conversation hit.
export function mergeConversations(hits: RankedHit[]): RankedHit[] {
  const titles = new Map(hits.filter(hit => hit.kind === 'conversation').map(hit => [hit.conversationId, hit.title]));
  const merged: RankedHit[] = [];
  const done = new Set<string>();
  for (const hit of hits) {
    const id = hit.conversationId;
    const own = id !== undefined && titles.has(id);
    if (!own || (hit.kind !== 'conversation' && hit.kind !== 'run')) {
      merged.push(hit);
      continue;
    }
    if (done.has(id)) continue;
    const run = hits.find(h => h.kind === 'run' && h.conversationId === id && h.fromOutput);
    if (hit.kind === 'conversation' && run) continue; // the run hit stands in for it, where it ranks
    if (hit.kind === 'run' && run !== hit) continue; // a run without an answer match adds nothing
    done.add(id);
    merged.push(hit.kind === 'run' ? { ...hit, title: titles.get(id)! } : hit);
  }
  return merged;
}

function firstMatch(text: string, terms: string[]): number {
  const lower = text.toLowerCase();
  const at = terms.map(term => lower.indexOf(term.toLowerCase())).filter(i => i >= 0);
  return at.length ? Math.min(...at) : -1;
}

// About 160 characters of the matched text around the first match, whitespace collapsed.
function snippet(doc: Pick<Doc, 'title' | 'body'>, terms: string[]): string {
  const text = (doc.body || doc.title).replace(/\s+/g, ' ').trim();
  const lower = text.toLowerCase();
  const at = terms.map(term => lower.indexOf(term.toLowerCase())).filter(i => i >= 0);
  const first = at.length ? Math.min(...at) : 0;
  const start = Math.max(0, Math.min(first - 50, text.length - SNIPPET));
  const part = text.slice(start, start + SNIPPET).trim();
  return `${start > 0 ? '…' : ''}${part}${start + SNIPPET < text.length ? '…' : ''}`;
}

const sectionOf = (mode?: string): SearchSection => (mode === 'documents' || mode === 'apps' ? mode : 'chat');
const reviewFlag = (actor: Actor, run: RecordData) => (run.actorId === actor.id ? {} : { review: true as const });
const firstLine = (text: string) => text.trim().split('\n')[0].slice(0, 100);
const rankUsecase = (view: RecordData) => (view.status === 'approved' ? 1e9 : 0) + (view.version ?? 0);
